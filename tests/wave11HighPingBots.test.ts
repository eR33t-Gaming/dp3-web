import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  BOT_SKILL_PRESETS,
  BotDirector,
  BotSkillPreset,
  DEFAULT_BOT_SKILL_PRESET,
  OpenBurstState,
  createBotSkillProfile,
  evaluateBotSkillProfileInto,
  normalizeBotSkillPreset,
  resolveWorldBotSkillPreset,
  updateOpenBurstCadenceInto,
} from '../packages/bots/src/index.js';
import { MatchWorld, SIM_TICK_RATE } from '../packages/sim/src/index.js';
import {
  AdaptiveInterpClock,
  AdaptiveInterpClockStats,
  DEFAULT_INTERP_MAX_DELAY_MS,
  DEFAULT_REMOTE_INTERP_RING_CAP,
  createRemoteInterpBuffer,
  createRemoteInterpPose,
  pushRemoteInterpSample,
  resetRemoteInterpBuffer,
  sampleRemoteInterpInto,
} from '../apps/client/src/visuals/remoteInterp.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/** Deterministic PRNG (Mulberry32) for repeatable high-ping/jitter/packet-loss simulation. */
function makeMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function setWorldBotSkill(world: MatchWorld, skill: BotSkillPreset): void {
  (world.settings as unknown as { botSkill?: BotSkillPreset }).botSkill = skill;
}

describe('Wave 11 — Adaptive sv_bot_skill, High-Ping 180Hz Remote Interpolation & Public README', () => {
  it('1. scales reaction, aim spread, tracking, turn rate, strafe & bursts smoothly across easy | normal | pro | adaptive', () => {
    expect(BOT_SKILL_PRESETS).toEqual(['easy', 'normal', 'pro', 'adaptive']);
    expect(DEFAULT_BOT_SKILL_PRESET).toBe('adaptive');
    expect(normalizeBotSkillPreset('  PRO ')).toBe('pro');
    expect(normalizeBotSkillPreset('invalid', 'normal')).toBe('normal');

    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w11_skill', 'SkillTest', map, 'ctf');
    const human = world.addPlayer('h1', 'GuestPlayer', false, 1);
    const bot = world.addPlayer('b1', '[BOT] Blitz', true, 2);
    const players = [human, bot];

    // Default omitted setting resolves cleanly to `'adaptive'`
    expect(resolveWorldBotSkillPreset(world)).toBe('adaptive');

    const easyProf = createBotSkillProfile('easy');
    const normProf = createBotSkillProfile('normal');
    const proProf = createBotSkillProfile('pro');

    setWorldBotSkill(world, 'easy');
    evaluateBotSkillProfileInto(world, players, easyProf);
    setWorldBotSkill(world, 'normal');
    evaluateBotSkillProfileInto(world, players, normProf);
    setWorldBotSkill(world, 'pro');
    evaluateBotSkillProfileInto(world, players, proProf);

    // Monotonic scaling: easy < normal < pro on lethality, easy > normal > pro on reaction & spread
    expect(easyProf.skillLevel).toBe(0);
    expect(normProf.skillLevel).toBe(0.5);
    expect(proProf.skillLevel).toBe(1);
    expect(easyProf.reactionOffsetMs).toBeGreaterThan(normProf.reactionOffsetMs);
    expect(normProf.reactionOffsetMs).toBeGreaterThan(proProf.reactionOffsetMs);
    expect(easyProf.spreadMult).toBeGreaterThan(normProf.spreadMult);
    expect(normProf.spreadMult).toBeGreaterThan(proProf.spreadMult);
    expect(easyProf.turnSpeedMult).toBeLessThan(normProf.turnSpeedMult);
    expect(normProf.turnSpeedMult).toBeLessThan(proProf.turnSpeedMult);
    expect(easyProf.burstPauseMult).toBeGreaterThan(normProf.burstPauseMult);
    expect(normProf.burstPauseMult).toBeGreaterThan(proProf.burstPauseMult);

    // Normal is an exact 1.0x / +0ms identity match with Wave 7-10 baseline
    expect(normProf.reactionOffsetMs).toBe(0);
    expect(normProf.spreadMult).toBe(1);
    expect(normProf.aimBlendMult).toBe(1);
    expect(normProf.turnSpeedMult).toBe(1);
    expect(normProf.burstPauseMult).toBe(1);
    expect(normProf.burstBallDelta).toBe(0);

    // Burst cadence scales smoothly with skill profile
    const stEasy: OpenBurstState = { shotsRemaining: 0, pauseUntilMs: 0, burstsCompleted: 0 };
    const stPro: OpenBurstState = { shotsRemaining: 0, pauseUntilMs: 0, burstsCompleted: 0 };
    updateOpenBurstCadenceInto(1000, 1, 'ctf', 'autococker', 450 * 450, 200, 0, stEasy, easyProf);
    updateOpenBurstCadenceInto(1000, 1, 'ctf', 'autococker', 450 * 450, 200, 0, stPro, proProf);
    expect(stPro.shotsRemaining).toBeGreaterThan(stEasy.shotsRemaining);
    updateOpenBurstCadenceInto(1300, 1, 'ctf', 'autococker', 450 * 450, 200, stEasy.shotsRemaining, stEasy, easyProf);
    updateOpenBurstCadenceInto(1300, 1, 'ctf', 'autococker', 450 * 450, 200, stPro.shotsRemaining, stPro, proProf);
    expect(stEasy.pauseUntilMs - 1300).toBeGreaterThan(stPro.pauseUntilMs - 1300);

    // Adaptive mode pacing against live human K/D:
    setWorldBotSkill(world, 'adaptive');
    const adapt = createBotSkillProfile('adaptive');

    // (a) No humans in match -> stays neutral normal (0.50)
    evaluateBotSkillProfileInto(world, [bot], adapt);
    expect(adapt.adaptiveHumanSamples).toBe(0);
    expect(adapt.skillLevel).toBeCloseTo(0.5, 5);

    // (b) Fresh 0-0 guest -> fair neutral normal (0.50)
    human.kills = 0;
    human.deaths = 0;
    human.captures = 0;
    evaluateBotSkillProfileInto(world, players, adapt);
    expect(adapt.adaptiveHumanSamples).toBe(1);
    expect(adapt.skillLevel).toBeCloseTo(0.5, 5);

    // (c) Struggling guest (0 kills, 6 deaths) -> eases smoothly toward Easy (< 0.15)
    human.kills = 0;
    human.deaths = 6;
    evaluateBotSkillProfileInto(world, players, adapt);
    expect(adapt.skillLevel).toBeLessThan(0.15);
    expect(adapt.reactionOffsetMs).toBeGreaterThan(70);
    expect(adapt.spreadMult).toBeGreaterThan(1.35);

    // (d) Dominating DP2 veteran (14 kills, 2 deaths, 2 caps) -> ramps up toward Pro (> 0.90)
    human.kills = 14;
    human.deaths = 2;
    human.captures = 2;
    evaluateBotSkillProfileInto(world, players, adapt);
    expect(adapt.skillLevel).toBeGreaterThan(0.9);
    expect(adapt.reactionOffsetMs).toBeLessThan(0);
    expect(adapt.spreadMult).toBeLessThan(0.8);

    // (e) Temporal slew prevents abrupt mid-duel difficulty snaps (<= 0.18 / sec!)
    const slewed = evaluateBotSkillProfileInto(world, players, adapt, 0.5, 0.1);
    expect(slewed).toBeGreaterThan(0.5);
    expect(slewed - 0.5).toBeLessThanOrEqual(0.02 + 1e-6);
  });

  it('2. live BotDirector honors easy/pro reaction pacing (still human-fair >=125ms) with zero tick budget or unstuck regression', () => {
    const map = buildBuiltinSpeedballMap();

    const measureFirstShotTick = (skill: BotSkillPreset): number => {
      const w = new MatchWorld(`w11_react_${skill}`, 'ReactSkill', map, 'ctf');
      setWorldBotSkill(w, skill);
      const bd = new BotDirector(w);
      const bot = w.addPlayer('b1', bd.nextBotCallsign(), true, 1);
      const human = w.addPlayer('h1', 'Peeker', false, 2);

      // Keep human hidden first 4 ticks, then peek into unobstructed north lane (Y=280)
      bot.pmove.origin = [-420, 280, 26];
      bot.yaw = 0;
      human.pmove.origin = [900, -480, 26];
      for (let t = 0; t < 4; t++) {
        bd.updateBots();
        w.step();
      }

      const startSeq = bot.shotSeq;
      for (let t = 1; t <= 48; t++) {
        bot.pmove.origin = [-420, 280, 26];
        bot.pmove.velocity = [0, 0, 0];
        human.pmove.origin = [-80, 280, 26];
        human.pmove.velocity = [0, 0, 0];
        bd.updateBots();
        w.step();
        if (bot.shotSeq > startSeq) return t;
      }
      return 999;
    };

    const proTick = measureFirstShotTick('pro');
    const easyTick = measureFirstShotTick('easy');
    // Even Pro respects >= 125ms human-fairness floor (>= 8 ticks @ 64Hz = 125ms)
    expect(proTick).toBeGreaterThanOrEqual(8);
    expect(proTick).toBeLessThan(24);
    // Easy waits noticeably longer before pulling the trigger (~265-355ms -> >= 16 ticks)
    expect(easyTick).toBeGreaterThan(proTick + 4);
    expect(easyTick).toBeLessThan(48);

    // 8-bot CTF soak across all 4 skill presets: 0 NaN/void, active nav movement, < 0.15ms/tick!
    for (const skill of BOT_SKILL_PRESETS) {
      const w = new MatchWorld(`w11_soak_${skill}`, 'SkillSoak', map, 'ctf');
      setWorldBotSkill(w, skill);
      const bd = new BotDirector(w);
      const bots = [];
      for (let k = 0; k < 4; k++) {
        bots.push(w.addPlayer(`t1_${k}`, bd.nextBotCallsign(), true, 1));
        bots.push(w.addPlayer(`t2_${k}`, bd.nextBotCallsign(), true, 2));
      }

      const ticks = SIM_TICK_RATE * 4;
      const startPos = bots.map((b) => [...b.pmove.origin]);
      // Warm up 2 ticks (initial spawn A* setup + JIT) before measuring steady-state 64Hz AI budget
      for (let wTick = 0; wTick < 2; wTick++) {
        bd.updateBots();
        w.step();
      }
      let totalAiMs = 0;
      for (let t = 0; t < ticks; t++) {
        const t0 = performance.now();
        bd.updateBots();
        totalAiMs += performance.now() - t0;
        w.step();
      }
      expect(bd.getActiveSkillProfile().preset).toBe(skill);
      expect(bd.getBotTacticalSnapshot(bots[0].id)?.skillPreset).toBe(skill);
      expect(totalAiMs / ticks).toBeLessThan(0.15);

      let movedCount = 0;
      for (let i = 0; i < bots.length; i++) {
        const [x, y, z] = bots[i].pmove.origin;
        expect(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)).toBe(true);
        if (Math.hypot(x - startPos[i][0], y - startPos[i][1]) > 80) movedCount++;
      }
      expect(movedCount).toBeGreaterThanOrEqual(6);
    }
  });

  it('3. high-ping (40ms / 75ms / 110ms) + ±18ms jitter + 2% packet-loss 180Hz interpolation harness stays smooth, monotonic, and zero-GC', () => {
    expect(DEFAULT_REMOTE_INTERP_RING_CAP).toBeGreaterThanOrEqual(10);
    expect(DEFAULT_INTERP_MAX_DELAY_MS).toBeGreaterThanOrEqual(90);

    const pingProfiles = [
      { label: '40ms_internet', baseRttMs: 40, jitterHalfMs: 18, lossRate: 0.02, seed: 11040 },
      { label: '75ms_internet', baseRttMs: 75, jitterHalfMs: 18, lossRate: 0.02, seed: 11075 },
      { label: '110ms_internet', baseRttMs: 110, jitterHalfMs: 18, lossRate: 0.02, seed: 11110 },
    ] as const;

    const serverTickMs = 1000 / 64; // 15.625 ms
    const frameDtMs = 1000 / 180; // 5.556 ms (180 Hz)
    const simDurationMs = 6000;

    // Ground-truth athlete trajectory: 420 u/s strafe-jumping + periodic jump arcs + bunker peek reversals
    const evalTruth = (tSec: number) => {
      const cycle = tSec % 0.68;
      const z = 24 + Math.max(0, 270 * cycle - 0.5 * 800 * cycle * cycle);
      const vz = cycle < 0.675 ? 270 - 800 * cycle : 0;
      const x = 340 * tSec + 42 * Math.sin(tSec * 2.4);
      const vx = 340 + 42 * 2.4 * Math.cos(tSec * 2.4);
      const y = 110 * Math.sin(tSec * 1.9);
      const vy = 110 * 1.9 * Math.cos(tSec * 1.9);
      const yaw = Math.atan2(vy, vx);
      return { x, y, z, vx, vy, vz, yaw };
    };

    const stats: AdaptiveInterpClockStats = {
      delayMs: 0,
      targetDelayMs: 0,
      jitterMs: 0,
      lossPaddingMs: 0,
    };

    for (const profile of pingProfiles) {
      const rng = makeMulberry32(profile.seed);
      const buf = createRemoteInterpBuffer();
      const slotRefs = buf.samples.slice();
      const pose = createRemoteInterpPose();
      const clock = new AdaptiveInterpClock();
      clock.reset(true);

      // Generate deterministic network packet schedule with base latency, ±18ms jitter & 2% packet loss
      interface NetPacket {
        serverTimeMs: number;
        arrivalMs: number;
        x: number;
        y: number;
        z: number;
        vx: number;
        vy: number;
        vz: number;
        yaw: number;
      }
      const packets: NetPacket[] = [];
      const oneWayMs = profile.baseRttMs * 0.5;
      let droppedCount = 0;

      for (let st = 0; st <= simDurationMs + 250; st += serverTickMs) {
        if (st > 60 && rng() < profile.lossRate) {
          droppedCount++;
          continue;
        }
        // Triangle-like bounded jitter in [-jitterHalfMs, +jitterHalfMs]
        const j = (rng() + rng() - 1) * profile.jitterHalfMs;
        const arrivalMs = Math.max(0, st + oneWayMs + j);
        const truth = evalTruth(st * 0.001);
        packets.push({
          serverTimeMs: st,
          arrivalMs,
          ...truth,
        });
      }
      expect(droppedCount, `${profile.label}: simulated drops`).toBeGreaterThanOrEqual(2);
      packets.sort((a, b) => a.arrivalMs - b.arrivalMs);

      let pktIdx = 0;
      let prevRenderMs = Number.NEGATIVE_INFINITY;
      let prevPoseValid = false;
      let prevX = 0;
      let prevY = 0;
      let prevZ = 0;
      let maxFrameStepU = 0;
      let falseSnapCount = 0;
      let maxExtrapSeen = 0;
      let validFrames = 0;
      let largeStepFrames = 0;

      // Run 180 Hz client render loop for full 6 seconds
      const startClientMs = oneWayMs + 64;
      for (let nowMs = startClientMs; nowMs <= simDurationMs; nowMs += frameDtMs) {
        while (pktIdx < packets.length && packets[pktIdx].arrivalMs <= nowMs) {
          const p = packets[pktIdx++];
          clock.observeSnapshot(p.arrivalMs, true, profile.jitterHalfMs * 0.6);
          pushRemoteInterpSample(
            buf,
            p.arrivalMs,
            p.x,
            p.y,
            p.z,
            p.yaw,
            0,
            p.vx,
            p.vy,
            p.vz,
          );
        }

        const rt = clock.computeRenderTimeMs(nowMs, frameDtMs * 0.001);
        expect(rt, `${profile.label}: monotonic renderTime`).toBeGreaterThanOrEqual(prevRenderMs);
        prevRenderMs = rt;

        const ok = sampleRemoteInterpInto(buf, rt, pose);
        if (!ok || !pose.valid) continue;

        expect(Number.isFinite(pose.x) && Number.isFinite(pose.y) && Number.isFinite(pose.z)).toBe(true);
        if (pose.snapped) falseSnapCount++;
        if (pose.extrapolatedMs > maxExtrapSeen) maxExtrapSeen = pose.extrapolatedMs;

        if (prevPoseValid) {
          const stepU = Math.hypot(pose.x - prevX, pose.y - prevY, pose.z - prevZ);
          if (stepU > maxFrameStepU) maxFrameStepU = stepU;
          // At 180Hz and ~450u/s max speed, ideal step is ~2.5u; > 16u indicates a visible rubber-band spike
          if (stepU > 16) largeStepFrames++;
        }
        prevPoseValid = true;
        prevX = pose.x;
        prevY = pose.y;
        prevZ = pose.z;
        validFrames++;
      }

      clock.writeStatsInto(stats);

      expect(validFrames).toBeGreaterThan(950);
      expect(falseSnapCount, `${profile.label}: zero false teleports`).toBe(0);
      expect(maxExtrapSeen, `${profile.label}: bounded extrapolation`).toBeLessThanOrEqual(45);
      expect(largeStepFrames, `${profile.label}: zero rubber-band spikes`).toBe(0);
      expect(maxFrameStepU, `${profile.label}: smooth 180Hz step`).toBeLessThan(14);
      // Adaptive jitter + loss buffer expanded above clean 32ms baseline while staying bounded <= 96ms!
      expect(stats.delayMs, `${profile.label}: adapted delay`).toBeGreaterThan(42);
      expect(stats.delayMs, `${profile.label}: bounded delay`).toBeLessThanOrEqual(DEFAULT_INTERP_MAX_DELAY_MS);

      // Zero per-frame allocation check: every ring slot object reference is untouched
      for (let i = 0; i < slotRefs.length; i++) {
        expect(buf.samples[i]).toBe(slotRefs[i]);
      }
    }
  });

  it('4. remoteInterp smooths post-extrapolation strafe-reversal seams and avoids false snaps on high-speed jump-pad gaps', () => {
    const buf = createRemoteInterpBuffer();
    const pose = createRemoteInterpPose();

    // A. Post-extrapolation strafe reversal seam:
    // Athlete moves +X at 400u/s, packet drops -> extrapolates 25ms forward (+10u),
    // then real packet arrives revealing athlete reversed strafe to -X!
    pushRemoteInterpSample(buf, 1000, 100, 0, 24, 0, 0, 400, 0, 0);
    pushRemoteInterpSample(buf, 1016, 106.4, 0, 24, 0, 0, 400, 0, 0);

    // Frame during packet drop (extrapolates +10u -> x = 116.4)
    sampleRemoteInterpInto(buf, 1041, pose);
    expect(pose.extrapolatedMs).toBeCloseTo(25, 4);
    const extrapX = pose.x;
    expect(extrapX).toBeCloseTo(116.4, 3);

    // Next real packet arrives at 1052: opponent actually reversed back to x = 98!
    pushRemoteInterpSample(buf, 1052, 98, 0, 24, Math.PI, 0, -320, 0, 0);

    // First 180Hz frame after recovery (t = 1046.56): glides smoothly instead of teleport-jumping 18u in 1 frame!
    sampleRemoteInterpInto(buf, 1046.56, pose);
    expect(pose.snapped).toBe(false);
    expect(Math.abs(pose.x - extrapX)).toBeLessThan(6);

    // Over the next ~220ms, error decays completely onto the true interpolated curve
    pushRemoteInterpSample(buf, 1280, 25, 0, 24, Math.PI, 0, -320, 0, 0);
    let lastX = pose.x;
    for (let t = 1052; t <= 1260; t += 5.556) {
      sampleRemoteInterpInto(buf, t, pose);
      expect(Number.isFinite(pose.x)).toBe(true);
      lastX = pose.x;
    }
    expect(Math.abs(lastX - 31.4)).toBeLessThan(12);

    // B. High-speed jump pad (900u/s) across a 160ms jitter/loss gap (~144-220u travel) does NOT falsely snap,
    //    whereas a genuine 1-tick respawn (> 180u in 16ms) STILL snaps immediately!
    resetRemoteInterpBuffer(buf);
    pushRemoteInterpSample(buf, 2000, 0, 0, 24, 0, 0, 900, 0, 350);
    pushRemoteInterpSample(buf, 2180, 215, 0, 80, 0, 0, 900, 0, 200); // 215u over 180ms gap = ~1200u/s jump pad
    sampleRemoteInterpInto(buf, 2090, pose);
    expect(pose.snapped).toBe(false);

    // Real 1-tick respawn (600u in 16ms) -> snaps immediately!
    pushRemoteInterpSample(buf, 2196, -500, 400, 24, Math.PI, 0, 0, 0, 0);
    sampleRemoteInterpInto(buf, 2188, pose);
    expect(pose.snapped).toBe(true);
    expect(pose.x).toBe(-500);
  });

  it('5. root README.md reflects Wave 10/11 highlights, preserves DP2 credits & House Style, and passes leak scan', () => {
    const readmePath = path.join(REPO_ROOT, 'README.md');
    const content = fs.readFileSync(readmePath, 'utf8');

    // Mandatory attribution & House Style
    expect(content).toContain('Calrathan, jitspoe, etc');
    expect(content).toContain('eR33t Gaming');
    expect(content).toContain('DP3: Repainted');
    expect(content).toContain('play.er33t.com');
    expect(content).toContain('CO₂');

    // Live Wave 10/11 features
    expect(content).toContain('38');
    expect(content).toContain('Demo Theater 2.0');
    expect(content).toContain('.dm2');
    expect(content).toContain('&pov=');
    expect(content).toContain('Pixel 11');
    expect(content).toContain('Solo Practice');
    expect(content).toContain('Private Scrims');
    expect(content).toContain('sv_bot_skill');
    expect(content).toContain('WebGPU');
    expect(content).toContain('WebGL2');

    // Zero local OS paths, internal hostnames, or credential leaks in public README
    const forbidden =
      /(?:[A-Z]:[/\\]Users[/\\]|\/home\/[a-z0-9_-]+\/|-----BEGIN [A-Z ]+ KEY-----|ghp_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|ec2-\d+-\d+-\d+-\d+)/i;
    expect(forbidden.test(content)).toBe(false);
  });
});
