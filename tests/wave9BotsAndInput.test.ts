import { describe, expect, it } from 'vitest';
import { Vec3, buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  BotDirector,
  ENDGAME_URGENCY_WINDOW_MS,
  EndgameUrgencyOutput,
  FRIENDLY_MIN_SEP_U,
  FriendlySeparationOutput,
  HUMAN_CROWD_MIN_SEP_U,
  HUMAN_FLAG_YIELD_DIST_U,
  HumanFlagYieldOutput,
  computeFriendlySeparationInto,
  evaluateEndgameUrgencyInto,
  evaluateHumanFlagYieldInto,
} from '../packages/bots/src/index.js';
import { MatchWorld, SIM_TICK_RATE } from '../packages/sim/src/index.js';
import {
  PlayerInputState,
  createMoveAxesOutput,
  createTickLatchesOutput,
  normalizeHoldAction,
} from '../apps/client/src/core/inputState.js';

describe('Wave 9 — Human-Aware Bot Teamwork, Endgame Urgency & Pure PlayerInputState', () => {
  it('1. yields enemy/neutral flags to closer or approaching human teammates and shifts to flank/cover escort', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w9_yield', 'YieldTest', map, 'ctf');
    const bots = new BotDirector(world);

    const bot = world.addPlayer('b_runner', bots.nextBotCallsign(), true, 1);
    const human = world.addPlayer('h_cap', 'HumanRunner', false, 1);
    const enemy = world.addPlayer('e_def', 'EnemyDef', true, 2);

    const enemyFlag = world.flags.find((f) => f.team === 2);
    expect(enemyFlag).toBeDefined();
    const flagOrigin: Vec3 = [enemyFlag!.origin[0], enemyFlag!.origin[1], enemyFlag!.origin[2]];
    const homeBase: Vec3 = [-860, 0, 26];

    const out: HumanFlagYieldOutput = {
      shouldYield: false,
      humanId: null,
      goalX: 0,
      goalY: 0,
      goalZ: 0,
      priorityThreatId: null,
    };

    // Case A: Human is closer to the enemy flag than the bot -> bot yields and covers flank (staying >= 120u off flag!)
    bot.pmove.origin = [flagOrigin[0] - 190, flagOrigin[1] + 20, flagOrigin[2]];
    human.pmove.origin = [flagOrigin[0] - 105, flagOrigin[1], flagOrigin[2]];
    human.pmove.velocity = [160, 0, 0];
    enemy.pmove.origin = [flagOrigin[0] + 900, flagOrigin[1], flagOrigin[2]]; // far away

    expect(
      evaluateHumanFlagYieldInto(bot, flagOrigin, [...world.players.values()], homeBase, out),
    ).toBe(true);
    expect(out.shouldYield).toBe(true);
    expect(out.humanId).toBe(human.id);
    expect(Math.hypot(out.goalX - flagOrigin[0], out.goalY - flagOrigin[1])).toBeGreaterThanOrEqual(119);
    expect(Math.hypot(out.goalX - human.pmove.origin[0], out.goalY - human.pmove.origin[1])).toBeGreaterThanOrEqual(96);

    // Case B: Bot is slightly closer (95u), BUT human is within 140u and actively sprinting toward flag -> STILL yields!
    bot.pmove.origin = [flagOrigin[0] - 95, flagOrigin[1] + 15, flagOrigin[2]];
    human.pmove.origin = [flagOrigin[0] - (HUMAN_FLAG_YIELD_DIST_U - 12), flagOrigin[1] - 10, flagOrigin[2]];
    human.pmove.velocity = [240, 0, 0];
    // Place an enemy contesting nearby -> escort goal interposes toward threat & flags priorityThreatId!
    enemy.pmove.origin = [flagOrigin[0] - 40, flagOrigin[1] + 260, flagOrigin[2]];

    expect(
      evaluateHumanFlagYieldInto(bot, flagOrigin, [...world.players.values()], homeBase, out),
    ).toBe(true);
    expect(out.shouldYield).toBe(true);
    expect(out.humanId).toBe(human.id);
    expect(out.priorityThreatId).toBe(enemy.id);

    // Case C: Human is far away (> 340u) -> bot takes the flag normally!
    human.pmove.origin = [flagOrigin[0] - 520, flagOrigin[1], flagOrigin[2]];
    human.pmove.velocity = [240, 0, 0];
    expect(
      evaluateHumanFlagYieldInto(bot, flagOrigin, [...world.players.values()], homeBase, out),
    ).toBe(false);
    expect(out.shouldYield).toBe(false);

    // Case D: Human is nearby (~130u) but retreating rapidly away from flag -> bot does NOT leave flag ungrabbed!
    human.pmove.origin = [flagOrigin[0] - 130, flagOrigin[1], flagOrigin[2]];
    human.pmove.velocity = [-240, 0, 0];
    bot.pmove.origin = [flagOrigin[0] - 170, flagOrigin[1], flagOrigin[2]];
    expect(
      evaluateHumanFlagYieldInto(bot, flagOrigin, [...world.players.values()], homeBase, out),
    ).toBe(false);

    // Case E: Live BotDirector simulation — bot & human push onto Team 2's raised flag deck (`z = 104`);
    // bot yields (`yieldingFlagToHumanId === human.id`) and NEVER snatches the flag out from under the human!
    const liveWorld = new MatchWorld('w9_yield_live', 'YieldLive', map, 'ctf');
    const liveBots = new BotDirector(liveWorld);
    const liveBot = liveWorld.addPlayer('b1', liveBots.nextBotCallsign(), true, 1);
    const liveHuman = liveWorld.addPlayer('h1', 'CapHuman', false, 1);
    const liveEnemyFlag = liveWorld.flags.find((f) => f.team === 2)!;

    // Equip top-tier marker so bot goes straight for flag assault (no spawn-rollout weapon detour)
    liveBot.marker = 'automag';
    liveBot.pmove.origin = [liveEnemyFlag.origin[0] - 80, liveEnemyFlag.origin[1] + 115, 104];
    liveHuman.pmove.origin = [liveEnemyFlag.origin[0] - 85, liveEnemyFlag.origin[1], 104];
    liveHuman.pmove.velocity = [180, 0, 0];

    let sawYieldSnapshot = false;
    for (let t = 0; t < SIM_TICK_RATE; t++) {
      // Keep human steadily edging in at ~85u on the raised flag deck while bot pivots to flank/cover
      liveHuman.pmove.origin = [liveEnemyFlag.origin[0] - 85, liveEnemyFlag.origin[1], 104];
      liveHuman.pmove.velocity = [160, 0, 0];
      liveBots.updateBots();
      liveWorld.step();
      const snap = liveBots.getBotTacticalSnapshot(liveBot.id);
      if (snap?.yieldingFlagToHumanId === liveHuman.id) {
        sawYieldSnapshot = true;
      }
    }

    expect(sawYieldSnapshot).toBe(true);
    expect(liveBot.carryingFlagId).toBeNull();
  });

  it('2. enforces >= 96u spacing around human teammates and sidesteps out of their forward peek/crosshair corridor', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w9_crowd', 'CrowdTest', map, 'ctf');
    const bots = new BotDirector(world);

    const bot = world.addPlayer('b1', bots.nextBotCallsign(), true, 1);
    const human = world.addPlayer('h1', 'Peeker', false, 1);
    const mateBot = world.addPlayer('b2', bots.nextBotCallsign(), true, 1);

    const sep: FriendlySeparationOutput = {
      sepForward: 0,
      sepRight: 0,
      active: false,
      neighborCount: 0,
    };

    // Place human at (0, 260, 26) peeking straight east (+X, yaw = 0)
    human.pmove.origin = [0, 260, 26];
    human.yaw = 0;
    mateBot.pmove.origin = [-900, -300, 26];

    // A. Bot standing 76u behind human (> 68u bot-bot threshold, < 96u human threshold!) -> pushes back cleanly!
    expect(76).toBeGreaterThan(FRIENDLY_MIN_SEP_U);
    expect(76).toBeLessThan(HUMAN_CROWD_MIN_SEP_U);
    bot.pmove.origin = [-76, 260, 26];
    computeFriendlySeparationInto(bot, [bot, human], 0, sep);
    expect(sep.active).toBe(true);
    expect(sep.neighborCount).toBe(1);
    expect(sep.humanCrosshairYield).toBe(false);
    expect(sep.sepForward).toBeLessThan(-0.15);

    // B. Same 76u spacing behind a BOT teammate -> stays silent (no regression to Wave 7 68u bot-bot threshold!)
    mateBot.pmove.origin = [0, 260, 26];
    computeFriendlySeparationInto(bot, [bot, mateBot], 0, sep);
    expect(sep.active).toBe(false);

    // C. Bot standing 135u directly in front of peeking human's crosshair (outside 96u bubble, inside 210u cone!)
    // Slightly to the human's left (+Y) -> bot steps crisply further left (+Y => negative sepRight at lookYaw=0)!
    bot.pmove.origin = [135, 272, 26];
    computeFriendlySeparationInto(bot, [bot, human], 0, sep);
    expect(sep.active).toBe(true);
    expect(sep.humanCrosshairYield).toBe(true);
    expect(sep.sepRight).toBeLessThan(-0.45);
    expect(Math.abs(sep.sepRight)).toBeGreaterThan(Math.abs(sep.sepForward) * 2);

    // D. Bot close in front of human's barrel at (52, 250, 26) (slightly right, -Y) -> steps crisply right (+sepRight)!
    bot.pmove.origin = [52, 250, 26];
    computeFriendlySeparationInto(bot, [bot, human], 0, sep);
    expect(sep.active).toBe(true);
    expect(sep.humanCrosshairYield).toBe(true);
    expect(sep.sepRight).toBeGreaterThan(0.45);

    // E. Live BotDirector simulation: bot starts directly in front of peeking human in open north lane ->
    // bot steps clear out of the human's sightline within 1 second!
    const liveWorld = new MatchWorld('w9_peek_live', 'PeekClear', map, 'ctf');
    const liveBots = new BotDirector(liveWorld);
    const liveHuman = liveWorld.addPlayer('h_peek', 'PeekHuman', false, 1);
    const liveBot = liveWorld.addPlayer('b_clear', liveBots.nextBotCallsign(), true, 1);

    liveHuman.pmove.origin = [-340, 260, 26];
    liveHuman.yaw = 0;
    liveBot.pmove.origin = [-225, 266, 26];
    liveBot.yaw = 0;

    for (let t = 0; t < SIM_TICK_RATE; t++) {
      // Human holds steady peeking down east lane
      liveHuman.pmove.origin = [-340, 260, 26];
      liveHuman.pmove.velocity = [0, 0, 0];
      liveHuman.yaw = 0;
      liveBots.updateBots();
      liveWorld.step();
    }

    const dx = liveBot.pmove.origin[0] - liveHuman.pmove.origin[0];
    const dy = liveBot.pmove.origin[1] - liveHuman.pmove.origin[1];
    const clearedLane = Math.abs(dy) >= 42 || dx < 12 || dx > 210;
    expect(clearedLane).toBe(true);
  });

  it('3. triggers final-60s endgame urgency when tied or trailing and pulls CTF/KOTH anchors onto decisive objective pushes', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('w9_endgame', 'EndgameTest', map, 'ctf');
    world.settings.timeLimitSec = 300;
    const out: EndgameUrgencyOutput = {
      active: false,
      remainingMs: 0,
      teamScore: 0,
      bestEnemyScore: 0,
      scoreDeficit: 0,
    };

    // > 60s left & trailing -> NOT urgent yet
    world.matchElapsedMs = 210_000; // 90s remaining
    world.scores = { 1: 0, 2: 2 };
    expect(evaluateEndgameUrgencyInto(world, 1, out)).toBe(false);
    expect(out.remainingMs).toBe(90_000);

    // <= 60s left & trailing -> URGENT!
    world.matchElapsedMs = 300_000 - ENDGAME_URGENCY_WINDOW_MS + 15_000; // 45s remaining
    world.scores = { 1: 1, 2: 2 };
    expect(evaluateEndgameUrgencyInto(world, 1, out)).toBe(true);
    expect(out.scoreDeficit).toBe(1);

    // <= 60s left & tied -> URGENT!
    world.scores = { 1: 2, 2: 2 };
    expect(evaluateEndgameUrgencyInto(world, 1, out)).toBe(true);
    expect(out.scoreDeficit).toBe(0);

    // <= 60s left & comfortably leading -> NOT urgent (play composed!)
    world.scores = { 1: 4, 2: 2 };
    expect(evaluateEndgameUrgencyInto(world, 1, out)).toBe(false);
    expect(out.scoreDeficit).toBe(-2);

    // Untimed match (timeLimitSec = 0) -> NOT urgent
    world.settings.timeLimitSec = 0;
    world.scores = { 1: 0, 2: 3 };
    expect(evaluateEndgameUrgencyInto(world, 1, out)).toBe(false);

    // Live CTF anchor push in final 45s when trailing
    const ctfWorld = new MatchWorld('w9_ctf_urg', 'CtfUrgent', map, 'ctf');
    ctfWorld.settings.timeLimitSec = 300;
    ctfWorld.matchElapsedMs = 255_000; // 45s remaining
    ctfWorld.scores = { 1: 1, 2: 2 };
    const ctfBots = new BotDirector(ctfWorld);
    const t1Bots = [
      ctfWorld.addPlayer('b1', ctfBots.nextBotCallsign(), true, 1),
      ctfWorld.addPlayer('b2', ctfBots.nextBotCallsign(), true, 1),
      ctfWorld.addPlayer('b3', ctfBots.nextBotCallsign(), true, 1),
      ctfWorld.addPlayer('b4', ctfBots.nextBotCallsign(), true, 1),
    ];
    // Park an enemy far at Team 2 base so anchor isn't distracted by home base intruder
    const e1 = ctfWorld.addPlayer('e1', ctfBots.nextBotCallsign(), true, 2);
    e1.pmove.origin = [860, 260, 26];

    // Step 2.5s -> find Team 1's assigned anchor and confirm endgameUrgent === true & forward push!
    const startXs = new Map<string, number>();
    for (const b of t1Bots) {
      b.pmove.origin = [-680, 240, 26];
      startXs.set(b.id, b.pmove.origin[0]);
    }
    for (let t = 0; t < Math.round(SIM_TICK_RATE * 2.5); t++) {
      e1.pmove.origin = [860, 260, 26];
      ctfBots.updateBots();
      ctfWorld.step();
    }

    const anchorBot = t1Bots.find((b) => ctfBots.getBotTacticalSnapshot(b.id)?.role === 'anchor');
    expect(anchorBot).toBeDefined();
    const anchorSnap = ctfBots.getBotTacticalSnapshot(anchorBot!.id)!;
    expect(anchorSnap.endgameUrgent).toBe(true);
    // Anchor bypassed passive home defense and drove forward toward midfield / enemy flag!
    expect(anchorBot!.pmove.origin[0]).toBeGreaterThan((startXs.get(anchorBot!.id) ?? -680) + 180);

    // Live KOTH endgame urgency: trailing Team 1 in final 35s converts passive perimeter_anchor -> hill_rusher!
    const kothWorld = new MatchWorld('w9_koth_urg', 'KothUrgent', map, 'koth');
    kothWorld.settings.timeLimitSec = 300;
    kothWorld.matchElapsedMs = 265_000; // 35s remaining
    kothWorld.scores = { 1: 40, 2: 85 };
    const kothBots = new BotDirector(kothWorld);
    const kb1 = kothWorld.addPlayer('k1', kothBots.nextBotCallsign(), true, 1);
    const kb2 = kothWorld.addPlayer('k2', kothBots.nextBotCallsign(), true, 1);
    const kb3 = kothWorld.addPlayer('k3', kothBots.nextBotCallsign(), true, 1);
    const kb4 = kothWorld.addPlayer('k4', kothBots.nextBotCallsign(), true, 1);
    const ke1 = kothWorld.addPlayer('ke1', kothBots.nextBotCallsign(), true, 2);

    // Force Team 2 to hold the hill so Team 1 MUST rush!
    if (kothWorld.modeState) {
      kothWorld.modeState.hillOwnerTeam = 2;
      kothWorld.modeState.hillContested = false;
    }
    ke1.pmove.origin = [0, 0, 26];
    for (let t = 0; t < 6; t++) {
      kothBots.updateBots();
      kothWorld.step();
    }

    const kothTeam1 = [kb1, kb2, kb3, kb4];
    const perimeterAnchors = kothTeam1.filter(
      (b) => kothBots.getBotWave6Diagnostics(b.id)?.modeRole === 'perimeter_anchor',
    );
    expect(perimeterAnchors.length).toBe(0);
    for (const b of kothTeam1) {
      expect(kothBots.getBotTacticalSnapshot(b.id)?.endgameUrgent).toBe(true);
    }
  });

  it('4. PlayerInputState handles Toggle Crouch (cl_toggle_crouch), repeat immunity, Hold Crouch, ||=' +
    ' edge latches, multi-substep 60Hz safety, Q2 jump taps, and resetAll()', () => {
    // Action normalization accepts both Q2 +cmd prefixes and bare names
    expect(normalizeHoldAction('+forward')).toBe('forward');
    expect(normalizeHoldAction('  +MoveDown ')).toBe('movedown');
    expect(normalizeHoldAction('crouch')).toBe('movedown');
    expect(normalizeHoldAction('+moveup')).toBe('moveup');
    expect(normalizeHoldAction('unknown_cmd')).toBeNull();

    const input = new PlayerInputState({ toggleCrouch: false });
    const axes = createMoveAxesOutput();
    const latches = createTickLatchesOutput();

    // --- A. Classic Hold Crouch & Movement Axis Cancellation (zero-GC identity check!) ---
    input.setActionHeld('+forward', true);
    input.setActionHeld('+moveright', true);
    input.setActionHeld('+movedown', true);
    expect(input.writeMoveAxesInto(axes)).toBe(axes);
    expect(axes).toEqual({
      forward: 1,
      right: 1,
      jumpHeld: false,
      crouch: true,
      fireHeld: false,
      grenadeHeld: false,
    });

    // Opposing keys cancel cleanly to 0; releasing crouch immediately uncrouches in Hold mode
    input.setActionHeld('+back', true);
    input.setActionHeld('+moveleft', true);
    input.setActionHeld('+movedown', false);
    input.writeMoveAxesInto(axes);
    expect(axes.forward).toBe(0);
    expect(axes.right).toBe(0);
    expect(axes.crouch).toBe(false);
    input.resetAll();

    // --- B. Toggle Crouch (`cl_toggle_crouch = true`): rising-edge only, OS repeat immune! ---
    input.setToggleCrouch(true);
    expect(input.isToggleCrouchEnabled()).toBe(true);
    expect(input.isCrouchActive()).toBe(false);

    // Rising edge #1 -> crouch ON
    input.setActionHeld('+movedown', true, false);
    expect(input.isCrouchActive()).toBe(true);
    expect(input.isCrouchToggled()).toBe(true);

    // OS key auto-repeat while held -> MUST NOT flip crouch OFF!
    input.setActionHeld('+movedown', true, true);
    input.setActionHeld('+movedown', true, true);
    expect(input.isCrouchActive()).toBe(true);

    // Key release -> stays crouched!
    input.setActionHeld('+movedown', false);
    expect(input.isCrouchActive()).toBe(true);
    input.writeMoveAxesInto(axes);
    expect(axes.crouch).toBe(true);

    // Rising edge #2 -> crouch OFF
    input.setActionHeld('+movedown', true, false);
    expect(input.isCrouchActive()).toBe(false);
    input.setActionHeld('+movedown', true, true); // repeat ignored
    expect(input.isCrouchActive()).toBe(false);
    input.setActionHeld('+movedown', false);
    expect(input.isCrouchActive()).toBe(false);

    // Repeat event arriving when not previously held (focus edge case) -> MUST NOT toggle!
    input.setActionHeld('+movedown', true, true);
    expect(input.isCrouchActive()).toBe(false);
    input.setActionHeld('+movedown', false);

    // Turning Toggle Crouch OFF while latched crouched immediately clears crouch!
    input.setActionHeld('+movedown', true, false);
    input.setActionHeld('+movedown', false);
    expect(input.isCrouchActive()).toBe(true);
    input.setToggleCrouch(false);
    expect(input.isCrouchActive()).toBe(false);
    expect(input.isCrouchToggled()).toBe(false);

    // Respawn / Death auto-stands cleanly (preserving held forward on respawn!)
    input.setToggleCrouch(true);
    input.setActionHeld('+forward', true);
    input.setActionHeld('+movedown', true, false);
    input.setActionHeld('+movedown', false);
    input.latch('fire');
    expect(input.isCrouchActive()).toBe(true);

    input.onRespawn();
    expect(input.isCrouchActive()).toBe(false);
    expect(input.isHeld('+forward')).toBe(true);
    expect(input.hasPendingLatches()).toBe(false);

    input.setActionHeld('+movedown', true, false);
    input.setActionHeld('+movedown', false);
    input.onDeath();
    expect(input.isCrouchActive()).toBe(false);

    // Optional jumpUncrouches behavior
    input.setJumpUncrouches(false);
    input.setActionHeld('+movedown', true, false);
    input.setActionHeld('+movedown', false);
    input.latch('jump');
    expect(input.isCrouchActive()).toBe(true); // preserved for Q2 crouch-jump by default!
    input.setJumpUncrouches(true);
    input.latch('jump');
    expect(input.isCrouchActive()).toBe(false); // uncrouches when opted in!
    input.resetAll();

    // --- C. Strict `||=` Edge Latches & 60 Hz Multi-Substep Safety ---
    // Rapid 1-frame press + release of jump & fire before tick consumes -> latches survive!
    input.setActionHeld('+moveup', true, false);
    input.setActionHeld('+moveup', false);
    input.setActionHeld('+attack', true, false);
    input.setActionHeld('+attack', false);
    input.latch('grenade', 1185);
    input.latch('smoke');
    input.latch('wipeVisor');
    expect(input.hasPendingLatches()).toBe(true);

    // Substep 0 consumes every latch once (zero-GC object identity!)
    expect(input.consumeTickLatchesInto(latches, 0)).toBe(latches);
    expect(latches).toEqual({
      jump: true,
      fire: true,
      grenade: true,
      grenadeCookMs: 1185,
      smoke: true,
      wipeVisor: true,
    });
    expect(input.hasPendingLatches()).toBe(false);

    // Substep 1 on same 60Hz frame returns all false/0 (ZERO double-fire!)
    input.consumeTickLatchesInto(latches, 1);
    expect(latches).toEqual({
      jump: false,
      fire: false,
      grenade: false,
      grenadeCookMs: 0,
      smoke: false,
      wipeVisor: false,
    });

    // Substep > 0 never destroys newly queued latches meant for next frame's substep 0
    input.latch('smoke');
    input.consumeTickLatchesInto(latches, 1);
    expect(latches.smoke).toBe(false);
    input.consumeTickLatchesInto(latches, 0);
    expect(latches.smoke).toBe(true);

    // --- D. Q2 Rapid-Tap Jump Command (scroll-wheel / sub-15.6ms re-tap pulse preservation) ---
    input.resetAll();
    // Tick 1: 1-frame tap
    input.setActionHeld('+moveup', true, false);
    input.setActionHeld('+moveup', false);
    input.consumeTickLatchesInto(latches, 0);
    expect(input.computeJumpCommand(false, latches.jump)).toBe(true);

    // Between Tick 1 and Tick 2: player rapidly re-taps Space/MWheelDown!
    input.setActionHeld('+moveup', true, false);
    input.setActionHeld('+moveup', false);
    input.consumeTickLatchesInto(latches, 0);
    // Tick 2 emits one falling-edge `false` so stepPmove sees jump release, AND re-queues the 1-frame tap!
    expect(input.computeJumpCommand(false, latches.jump)).toBe(false);
    expect(input.hasPendingLatches()).toBe(true);

    // Tick 3 fires the preserved re-tap cleanly!
    input.consumeTickLatchesInto(latches, 0);
    expect(latches.jump).toBe(true);
    expect(input.computeJumpCommand(false, latches.jump)).toBe(true);

    // --- E. Full `resetAll()` (window blur / pointer-lock loss / chat / console / menu) ---
    input.setToggleCrouch(true);
    input.setActionHeld('+forward', true);
    input.setActionHeld('+moveleft', true);
    input.setActionHeld('+attack', true);
    input.setActionHeld('+movedown', true, false);
    input.latch('grenade', 800);
    input.latch('smoke');
    input.latch('wipeVisor');

    input.resetAll();
    input.writeMoveAxesInto(axes);
    expect(axes).toEqual({
      forward: 0,
      right: 0,
      jumpHeld: false,
      crouch: false,
      fireHeld: false,
      grenadeHeld: false,
    });
    expect(input.hasPendingLatches()).toBe(false);
    expect(input.isCrouchToggled()).toBe(false);
  });
});
