import { describe, expect, it } from 'vitest';
import {
  AdaptiveInterpClock, createRemoteInterpBuffer, createRemoteInterpPose,
  pushRemoteInterpSample, resetRemoteInterpBuffer, sampleRemoteInterpInto,
} from '../apps/client/src/visuals/remoteInterp.js';
import { AthleteGait } from '../apps/client/src/render/athleteGait.js';
import { BotMotion } from '../packages/bots/src/botMotion.js';

describe('athlete movement', () => {
  it('keeps constant speed when two 64 Hz snapshots arrive together', () => {
    const clock = new AdaptiveInterpClock();
    const buf = createRemoteInterpBuffer();
    const pose = createRemoteInterpPose();
    const epoch = 700_000, start = 3100, tick = 1000 / 64;
    let next = 0, prev = 0, maxSpeedError = 0, frames = 0;
    for (let t = 0; t < 3000; t += 5) {
      while (Math.ceil(next / 2) * 2 * tick <= t) {
        const ms = next * tick;
        if (clock.observeTick(epoch + ms, start + Math.ceil(next / 2) * 2 * tick, true)) {
          resetRemoteInterpBuffer(buf);
        }
        pushRemoteInterpSample(buf, epoch + ms, 0.32 * ms, 0, 0, 0, 0, 320, 0, 0);
        next++;
      }
      const frame = clock.computeRenderTimeMs(start + t, 0.005);
      expect(sampleRemoteInterpInto(buf, frame, pose)).toBe(true);
      if (t > 700) {
        maxSpeedError = Math.max(maxSpeedError, Math.abs((pose.x - prev) * 200 - 320));
        expect(pose.extrapolatedMs).toBe(0);
        frames++;
      }
      prev = pose.x;
    }
    expect(frames).toBeGreaterThan(400);
    expect(maxSpeedError).toBeLessThan(12);
    // New room, much smaller simulation clock.
    expect(clock.observeTick(0, start + 3000, true)).toBe(true);
    expect(clock.computeRenderTimeMs(start + 3000, 0.005)).toBeLessThanOrEqual(0);
    expect(clock.observeTick(0, start + 3000, true)).toBe(false);
  });

  it('keeps the jump, crouch, slide and velocity with the displayed pose', () => {
    const buf = createRemoteInterpBuffer(), pose = createRemoteInterpPose();
    pushRemoteInterpSample(buf, 10, 0, 0, 0, 0, 0, 0, 100, 0, false, undefined, { ducked: true, crouchSliding: true });
    pushRemoteInterpSample(buf, 30, 0, 2, 2, 0, 0, 0, 100, 200, false, undefined, { onGround: false });
    for (const t of [0, 14, 26, 34]) {
      sampleRemoteInterpInto(buf, t, pose);
      expect(pose.onGround).toBe(t < 20);
      expect(pose.ducked).toBe(t < 20);
      expect(pose.crouchSliding).toBe(t < 20);
      expect(pose.vy).toBeCloseTo(100);
    }
    pushRemoteInterpSample(buf, 50, 600, 0, 0, 0, 0, 0, 0, 0, true);
    sampleRemoteInterpInto(buf, 31, pose);
    expect(pose.snapped && pose.onGround && !pose.ducked).toBe(true);
  });

  it('keeps the run cycle when shooting and preserves a short hop across landings', () => {
    const gait = new AthleteGait();
    for (let t = 0; t < 64; t++) gait.advance(0, 0, -9, 0, true, false, 1 / 64);
    expect(gait.speed).toBeCloseTo(9, 4);
    expect(gait.groundClip(false, true)).toBe('run');
    expect(gait.groundClip(true, true)).toBe('crouch_walk');
    const beforeJump = gait.step;
    gait.advance(0, 4, -9, 0, false, false, 0.05);
    expect(gait.step).toBe(beforeJump);
    for (let t = 0; t < 32; t++) gait.advance(8, 0, 0, 0, true, false, 1 / 64);
    expect(gait.hips).toBeLessThan(-0.7);
    for (let t = 0; t < 32; t++) gait.advance(0, 0, 7, 0, true, false, 1 / 64);
    expect(gait.direction).toBe(-1);
    gait.reset();
    expect(gait.groundClip(false, true)).toBe('attack');
    expect(gait.step).toBe(0);
  });

  it('brakes into a turn and commits across the rear angle seam', () => {
    const m = new BotMotion();
    m.turn(Math.PI - 0.05, 0, true, 1);
    const start = m.yawStep;
    expect(start).toBeGreaterThan(0);
    m.turn(-Math.PI + 0.04, 0, true, 1);
    expect(m.yawStep).toBeGreaterThan(start);
    let error = 1.8;
    for (let i = 0; i < 64; i++) {
      const previous = m.yawStep;
      m.turn(error, 0, true, 1);
      expect(Math.abs(m.yawStep - previous)).toBeLessThan(0.017);
      // Even a 103-degree turn should still be in progress after 375 ms.
      if (i === 23) expect(error).toBeGreaterThan(0.1);
      error -= m.yawStep;
      expect(Math.abs(m.yawStep)).toBeLessThan(0.077);
    }
    expect(Math.abs(error)).toBeLessThan(0.003);
    m.reset();
    expect(m.yawStep).toBe(0);
  });

  it('decouples marker turns from steps and lets traversal bypass ground steering', () => {
    const m = new BotMotion();
    m.steer(0, 1, 0, true);
    m.steer(Math.PI / 2, 0, 1, true);
    expect(m.right).toBeCloseTo(1);
    expect(m.forward).toBeCloseTo(0);
    m.steer(Math.PI / 2, 0, -1, true);
    expect(m.right).toBeGreaterThan(0);
    m.steer(Math.PI / 2, 0, -1, false);
    expect(m.right).toBe(-1);
    expect(m.runningJump(0, 2, 80, 1, false, true)).toBe(false);
    expect(m.runningJump(0, 2, 500, 0.3, false, true)).toBe(false);
    expect(m.runningJump(0, 2, 500, 1, false, true)).toBe(true);
    expect(m.runningJump(650, 2, 500, 1, false, true)).toBe(false);
    m.reset();
    expect(m.runningJump(650, 2, 500, 1, false, true)).toBe(true);
  });
});
