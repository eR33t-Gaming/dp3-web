import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { BotDirector, createBotSkillProfile, evaluateBotSkillProfileInto } from '../packages/bots/src/index.js';
import { BotMotion } from '../packages/bots/src/botMotion.js';
import {
  buildPublicRoomSettings, buildScrimRoomSettings, MatchWorld, SIM_TICK_RATE,
} from '../packages/sim/src/index.js';
import { BotFollowEye } from '../apps/client/src/visuals/remoteInterp.js';

describe('Bot view motion', () => {
  it('bounds both axes across abrupt changes of intent, even at Pro pace', () => {
    const motion = new BotMotion();
    let maxYaw = 0, maxPitch = 0, maxChange = 0, maxPitchChange = 0;
    for (let i = 0; i < 500; i++) {
      const prevYaw = motion.yawStep, prevPitch = motion.pitchStep;
      motion.turn(i % 40 < 20 ? 2.6 : -2.6, i % 32 < 16 ? 0.85 : -0.85, i % 60 < 36, 1.18);
      maxYaw = Math.max(maxYaw, Math.abs(motion.yawStep));
      maxPitch = Math.max(maxPitch, Math.abs(motion.pitchStep));
      maxChange = Math.max(maxChange, Math.abs(prevYaw - motion.yawStep));
      maxPitchChange = Math.max(maxPitchChange, Math.abs(prevPitch - motion.pitchStep));
    }
    expect(maxYaw * SIM_TICK_RATE * 180 / Math.PI).toBeLessThan(333);
    expect(maxPitch * SIM_TICK_RATE * 180 / Math.PI).toBeLessThan(55);
    expect(maxChange).toBeLessThan(0.017);
    expect(maxPitchChange).toBeLessThan(0.003);
  });

  it('lets the feet lead through a loop instead of spinning the POV round and round', () => {
    const m = new BotMotion();
    let swept = 0;
    for (let i = 0; i < SIM_TICK_RATE * 2; i++) {
      m.turn(2.0, 0, false, 1);
      swept += m.yawStep;
    }
    expect(swept).toBeGreaterThan(Math.PI);
    expect(swept).toBeLessThan(1.8 * Math.PI);
    for (let i = 0; i < 10; i++) m.turn(-1.5, 0, true, 1);
    expect(m.yawStep).toBeLessThan(-0.05);
    m.reset();
    m.turn(0, 0, false, 1);
    expect(m.yawStep).toBe(0);
  });

  it('holds a tuck through brief loss of contact and yields immediately to traversal', () => {
    const m = new BotMotion();
    expect(m.tuck(0, true, 1, true)).toBe(true);
    expect(m.tuck(140, false, 1, true)).toBe(true);
    expect(m.tuck(160, true, 1, false)).toBe(false);
    expect(m.tuck(550, true, 1, true)).toBe(false);
    expect(m.tuck(3000, true, 1, true)).toBe(true);
    m.reset();
    expect(m.tuck(0, false, 1, true)).toBe(false);
  });

  it('eases a stance over 125ms and cuts cleanly on switches, teleports and seeks', () => {
    for (const fps of [60, 180, 360]) {
      const eye = new BotFollowEye();
      expect(eye.sample('a', 0, 22)).toBe(22);
      let h = 22;
      for (let i = 1; i < fps / 8; i++) {
        const next = eye.sample('a', 1000 * i / fps, -2);
        expect(next).toBeLessThanOrEqual(h);
        expect(h - next).toBeLessThan(5);
        h = next;
      }
      expect(eye.sample('a', 125, -2)).toBe(-2);
      expect(eye.sample('b', 126, 22)).toBe(22);
      expect(eye.sample('b', 130, -2, true)).toBe(-2);
      expect(eye.sample('b', 40, 22)).toBe(22);
      expect(eye.sample('b', 600, -2)).toBe(-2);
    }
  });
});

describe('Public CTF aim', () => {
  it('keeps a single streak below Pro and respects the selected preset and scrims', () => {
    const settings = buildPublicRoomSettings('ctf');
    const w = new MatchWorld('lobby', 'Test', buildBuiltinSpeedballMap(), 'ctf', settings);
    const h = w.addPlayer('h', 'Player', false, 1);
    const profile = createBotSkillProfile();
    expect(evaluateBotSkillProfileInto(w, [h], profile)).toBeCloseTo(0.3);
    h.kills = 49;
    h.deaths = 12;
    expect(evaluateBotSkillProfileInto(w, [h], profile)).toBeCloseTo(0.6);
    expect(evaluateBotSkillProfileInto(w, [h], profile, 0.3, 0.125)).toBeLessThan(0.33);
    w.updateSettings({ botSkill: 'pro' });
    expect(evaluateBotSkillProfileInto(w, [h], profile)).toBe(1);
    const privateRoom = new MatchWorld('priv', 'Practice', w.map, 'ctf', buildScrimRoomSettings('ctf'));
    expect(evaluateBotSkillProfileInto(privateRoom, [h], profile)).toBe(1);
  });

  it('allows a reaction window on the open lane but still punishes standing still', () => {
    const w = new MatchWorld('peek', 'Peek', buildBuiltinSpeedballMap(), 'ctf', buildPublicRoomSettings('ctf'));
    const d = new BotDirector(w);
    const b = w.addPlayer('b', 'Bot', true, 1), h = w.addPlayer('h', 'Player', false, 2);
    b.yaw = 0;
    b.pitch = 0;
    let first = 0;
    for (let i = 1; i <= SIM_TICK_RATE && !first; i++) {
      b.pmove.origin = [-420, 280, 26];
      h.pmove.origin = [-80, 280, 26];
      b.pmove.velocity = [0, 0, 0];
      h.pmove.velocity = [0, 0, 0];
      d.updateBots();
      w.step();
      if (b.shotSeq > 0) first = i;
    }
    expect(first).toBeGreaterThanOrEqual(20);
    expect(first).toBeLessThanOrEqual(42);
  });

  it('does not use the carrier hint as vision behind the bot or shoot a fleeting glimpse', () => {
    for (const behind of [false, true]) {
      const w = new MatchWorld('lane', 'Lane', buildBuiltinSpeedballMap(), 'ctf', buildPublicRoomSettings('ctf'));
      const d = new BotDirector(w);
      const b = w.addPlayer('b', 'Bot', true, 1);
      const h = w.addPlayer('h', 'Carrier', false, 2);
      b.marker = 'autococker';
      if (behind) h.carryingFlagId = w.flags[0].id;
      let maxTurn = 0;
      for (let i = 0; i < 40; i++) {
        b.pmove.origin = [-220, 280, 26];
        b.pmove.velocity = [0, 0, 0];
        b.yaw = 0;
        h.pmove.origin = behind ? [-500, 280, 26] : i < 4 ? [160, 280, 26] : [420, 0, 26];
        h.pmove.velocity = [0, 0, 0];
        d.updateBots();
        maxTurn = Math.max(maxTurn, Math.abs(b.pendingInput.yaw));
        w.step();
      }
      expect(maxTurn).toBeLessThan(0.06);
      expect(d.getBotTacticalSnapshot('b')?.suppressing).toBe(false);
      expect(b.shotSeq).toBe(0);
    }
  });
});
