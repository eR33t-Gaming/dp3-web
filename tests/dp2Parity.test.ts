import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { BspCollider, buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import {
  BARREL_PROFILES,
  BinaryDecodeContext,
  DEFAULT_ROOM_SETTINGS,
  DUCK_EYE_Z,
  GRENADE_BANK_TOTAL_BALLS,
  GRENADE_FUSE_MS,
  INPUT_BIT_THROW_SMOKE,
  MARKER_PROFILES,
  MAX_LAG_COMP_MS,
  MatchWorld,
  MarkerId,
  OP_BINARY_PONG,
  OP_BINARY_SNAPSHOT,
  OP_SERVER_PING,
  PHYSICS_PRESETS,
  PM_MAXSPEED,
  PmoveState,
  RULESET_PRESETS,
  RoomSettings,
  SIM_DT,
  SIM_TICK_RATE,
  STAND_EYE_Z,
  ServerMessage,
  decodeBinaryInput,
  decodeBinarySnapshot,
  decodeServerPing,
  encodeBinaryInput,
  encodeBinaryPing,
  encodeBinarySnapshot,
  encodeClientPong,
  getEffectiveScoreLimit,
  getEffectiveSmokeGrenadesEnabled,
  getEffectiveTimeLimitSec,
  splatSurfaceForTextureName,
  stepPmove,
} from '../packages/sim/src/index.js';
import { createDp3Server } from '../apps/server/src/index.js';

function createPmoveState(origin: [number, number, number]): PmoveState {
  return {
    origin: [origin[0], origin[1], origin[2]],
    velocity: [0, 0, 0],
    onGround: true,
    jumpHeld: false,
    ducked: false,
    rampSliding: false,
    crouchSliding: false,
    eyeHeight: STAND_EYE_Z,
  };
}

describe('Round 4 Bucket A & B — True Q2 / DP2 Movement Parity', () => {
  it('accelerates cleanly past 380 u/s via classic Q2 45° W+A / W+D strafe-jumping under q2_plus_arena', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    expect(cfg.airAccelMode).toBe('q2');
    expect(cfg.airAccel).toBe(1.0);
    expect(cfg.oldSlopePhysics).toBe(true);
    expect(cfg.maxJumpVelocity).toBe(Infinity);
    expect(cfg.halfGravityVerlet).toBe(true);
    expect(cfg.allowAirDuck).toBe(false);

    // Clear 2200u runway down y = 260 (well clear of flag decks y<=240 and north bunkers y>=340)
    const state = createPmoveState([-1020, 260, 24.05]);

    // Build initial ground run speed (~300 u/s)
    for (let i = 0; i < 32; i++) {
      stepPmove(
        collider,
        state,
        { forward: 1, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
        SIM_DT,
        cfg,
      );
    }
    const groundSpeed = Math.hypot(state.velocity[0], state.velocity[1]);
    expect(groundSpeed).toBeGreaterThan(295);
    expect(groundSpeed).toBeLessThanOrEqual(305);

    // Chain alternating 45° W+A / W+D strafe-jumps along the runway
    let peakSpeed = groundSpeed;
    let strafeSign: 1 | -1 = 1; // +1 => W+A (right = -1), -1 => W+D (right = +1)
    let wasOnGround = state.onGround;
    let jumpCount = 0;

    for (let t = 0; t < 240; t++) {
      if (state.onGround && !wasOnGround) {
        strafeSign = strafeSign === 1 ? -1 : 1;
      }
      wasOnGround = state.onGround;

      const vx = state.velocity[0];
      const vy = state.velocity[1];
      const spd = Math.hypot(vx, vy);
      const velAngle = spd > 1 ? Math.atan2(vy, vx) : 0;
      // Optimal Q2 PM_Accelerate(1.0) strafe angle: cos(theta) = (wishspeed - accelspeed) / speed
      const optAngle = Math.acos(
        Math.min(0.999, (PM_MAXSPEED - PM_MAXSPEED * SIM_DT) / Math.max(PM_MAXSPEED, spd)),
      );
      const yaw =
        strafeSign === 1
          ? velAngle + optAngle - Math.PI / 4
          : velAngle - optAngle + Math.PI / 4;

      const doJump = state.onGround && !state.jumpHeld;
      if (doJump) jumpCount++;

      stepPmove(
        collider,
        state,
        {
          forward: 1,
          right: strafeSign === 1 ? -1 : 1,
          yaw,
          pitch: 0,
          jump: doJump,
          crouch: false,
        },
        SIM_DT,
        cfg,
      );

      const curSpeed = Math.hypot(state.velocity[0], state.velocity[1]);
      if (curSpeed > peakSpeed) peakSpeed = curSpeed;
    }

    expect(jumpCount).toBeGreaterThanOrEqual(4);
    expect(peakSpeed).toBeGreaterThan(380);
  });

  it('achieves exact Half-Gravity Verlet single-jump apex (45.55 ± 0.2 u) identically at BOTH 64Hz and 128Hz', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    const measureApex = (hz: number, verlet: boolean): number => {
      const dt = 1 / hz;
      const state = createPmoveState([-700, 260, 24.5]);
      const testCfg = verlet ? cfg : { ...cfg, halfGravityVerlet: false };

      // Settle cleanly onto the floor
      for (let i = 0; i < 8; i++) {
        stepPmove(
          collider,
          state,
          { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false },
          dt,
          testCfg,
        );
      }
      expect(state.onGround).toBe(true);
      const startZ = state.origin[2];

      let maxZ = startZ;
      for (let i = 0; i < hz; i++) {
        stepPmove(
          collider,
          state,
          { forward: 0, right: 0, yaw: 0, pitch: 0, jump: i === 0, crouch: false },
          dt,
          testCfg,
        );
        if (state.origin[2] > maxZ) maxZ = state.origin[2];
      }
      return maxZ - startZ;
    };

    const apex64 = measureApex(64, true);
    const apex128 = measureApex(128, true);
    const eulerApex64 = measureApex(64, false);

    expect(Math.abs(apex64 - 45.55)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(apex128 - 45.55)).toBeLessThanOrEqual(0.2);
    expect(Math.abs(apex64 - apex128)).toBeLessThan(0.05);
    // Sanity check: legacy Euler integration at 64Hz lost ~2.08u vs Verlet
    expect(eulerApex64).toBeLessThan(44.0);
  });

  it('enforces ground-only ducking: holding crouch while airborne (|vz| > 150) NEVER sets ducked = true', () => {
    const map = buildBuiltinSpeedballMap();
    const collider = new BspCollider(map);
    const cfg = PHYSICS_PRESETS.q2_plus_arena;

    // Case 1: Jump while holding crouch (vz ~ 270 -> |vz| > 150)
    const jumpState = createPmoveState([-700, 260, 24.05]);
    stepPmove(
      collider,
      jumpState,
      { forward: 0, right: 0, yaw: 0, pitch: 0, jump: true, crouch: false },
      SIM_DT,
      cfg,
    );
    expect(jumpState.onGround).toBe(false);
    expect(jumpState.velocity[2]).toBeGreaterThan(200);

    for (let i = 0; i < 6; i++) {
      stepPmove(
        collider,
        jumpState,
        { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
        SIM_DT,
        cfg,
      );
      expect(Math.abs(jumpState.velocity[2])).toBeGreaterThan(150);
      expect(jumpState.ducked).toBe(false);
      expect(jumpState.eyeHeight).toBe(STAND_EYE_Z);
    }

    // Case 2: Falling fast airborne (vz < -150) while holding crouch
    const fallState = createPmoveState([-700, 260, 220]);
    fallState.onGround = false;
    fallState.velocity = [0, 0, -180];
    for (let i = 0; i < 4; i++) {
      stepPmove(
        collider,
        fallState,
        { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
        SIM_DT,
        cfg,
      );
      expect(Math.abs(fallState.velocity[2])).toBeGreaterThan(150);
      expect(fallState.ducked).toBe(false);
    }

    // Case 3: Grounded crouch works normally and clears when launched airborne with |vz| > 150
    const groundState = createPmoveState([-700, 260, 24.05]);
    stepPmove(
      collider,
      groundState,
      { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
      SIM_DT,
      cfg,
    );
    expect(groundState.onGround).toBe(true);
    expect(groundState.ducked).toBe(true);
    expect(groundState.eyeHeight).toBe(DUCK_EYE_Z);

    // Jump out of duck while continuing to hold crouch -> stands cleanly once |vz| > 150
    stepPmove(
      collider,
      groundState,
      { forward: 0, right: 0, yaw: 0, pitch: 0, jump: true, crouch: true },
      SIM_DT,
      cfg,
    );
    stepPmove(
      collider,
      groundState,
      { forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: true },
      SIM_DT,
      cfg,
    );
    expect(Math.abs(groundState.velocity[2])).toBeGreaterThan(150);
    expect(groundState.ducked).toBe(false);
  });
});

describe('Round 4 Bucket A & B — Zero Behind-Bunker Deaths & Anti-Spoof Netcode', () => {
  it('scores ZERO behind-bunker hits from a 300ms RTT shooter in BOTH lagCompMode="off" AND "forward"', () => {
    const map = buildBuiltinSpeedballMap();

    // Positive control first: if victim stays exposed at bunker corner y=132, shooter hits cleanly
    {
      const ctrl = new MatchWorld('ctrl', 'Ctrl', map, 'ctf', {
        lagCompMode: 'off',
        lagCompMaxMs: 40,
        ruleset: 'q2_un_nerfed',
      });
      const shooter = ctrl.addPlayer('h1', 'HighPing', false, 1);
      const victim = ctrl.addPlayer('h2', 'Peeker', false, 2);
      shooter.pingMs = 300;
      shooter.pingMeasured = true;
      ctrl.switchMarker(shooter, 'autococker');
      shooter.barrel = 'chrome';
      shooter.pmove.origin = [-560, 132, 24.05];
      shooter.pmove.velocity = [0, 0, 0];
      victim.pmove.origin = [-300, 132, 24.05];
      victim.pmove.velocity = [0, 0, 0];

      ctrl.applyHumanInput('h1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
      });

      let hit = false;
      for (let t = 0; t < 25; t++) {
        if (ctrl.step().tickSplats.some((s) => s.hitPlayerId === 'h2')) hit = true;
      }
      expect(hit).toBe(true);
      expect(victim.alive).toBe(false);
    }

    // 1. Lateral retreat behind solid tall mid-field bunker ([-440,-110,0]..[-360,110,76])
    for (const mode of ['off', 'forward'] as const) {
      const world = new MatchWorld(`bunker_lat_${mode}`, 'BunkerLat', map, 'ctf', {
        lagCompMode: mode,
        lagCompMaxMs: 40,
        ruleset: 'q2_un_nerfed',
      });
      const shooter = world.addPlayer('h1', 'HighPing', false, 1);
      const victim = world.addPlayer('h2', 'BunkerPro', false, 2);
      shooter.pingMs = 300;
      shooter.pingMeasured = true;
      world.switchMarker(shooter, 'autococker');
      shooter.barrel = 'chrome';

      shooter.pmove.origin = [-560, 132, 24.05];
      shooter.pmove.velocity = [0, 0, 0];
      victim.pmove.origin = [-300, 132, 24.05];
      victim.pmove.velocity = [0, -300, 0];

      // Victim runs laterally behind the solid bunker for 14 ticks (~219ms; within 300ms RTT history window)
      world.applyHumanInput('h2', {
        seq: 1,
        dtMs: 16,
        forward: 1,
        right: 0,
        yaw: -Math.PI / 2,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
      });
      for (let t = 0; t < 14; t++) {
        world.step();
      }
      // Victim is now safely behind bunker (y < 90, well inside bunker y in [-110, 110])
      expect(victim.pmove.origin[1]).toBeLessThan(90);

      // Stop victim behind cover and have 300ms RTT shooter fire directly down the corner sightline (y=132)
      world.applyHumanInput('h2', {
        seq: 2,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: -Math.PI / 2,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
      });
      world.applyHumanInput('h1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
      });

      let hits = 0;
      for (let t = 0; t < 35; t++) {
        const { tickSplats } = world.step();
        if (tickSplats.some((s) => s.hitPlayerId === 'h2')) hits++;
      }

      expect(hits, `lateral behind-bunker hits in mode=${mode}`).toBe(0);
      expect(victim.alive, `victim alive in mode=${mode}`).toBe(true);
      expect(shooter.kills, `shooter kills in mode=${mode}`).toBe(0);
    }

    // 2. Vertical duck behind 46u waist-high snake bunker ([-300,440,0]..[-120,512,46])
    // Positive control: standing victim's head (z=46..56) exposed over 46u bunker IS hit
    {
      const ctrlDuck = new MatchWorld('ctrl_duck', 'CtrlDuck', map, 'ctf', {
        lagCompMode: 'off',
        lagCompMaxMs: 40,
        ruleset: 'q2_un_nerfed',
      });
      const shooter = ctrlDuck.addPlayer('h1', 'HighPing', false, 1);
      const victim = ctrlDuck.addPlayer('h2', 'HeadGlitch', false, 2);
      shooter.pingMs = 300;
      shooter.pingMeasured = true;
      ctrlDuck.switchMarker(shooter, 'carbine');
      shooter.barrel = 'steel';
      shooter.pmove.origin = [-210, 320, 24.05];
      shooter.pmove.velocity = [0, 0, 0];
      victim.pmove.origin = [-210, 540, 24.05];
      victim.pmove.velocity = [0, 0, 0];

      ctrlDuck.applyHumanInput('h1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: Math.PI / 2,
        pitch: 0.032, // Clears z=46 bunker at y=440..512 and tags standing head z<=56 at y=540
        jump: false,
        crouch: false,
        fire: true,
      });
      let hit = false;
      for (let t = 0; t < 25; t++) {
        if (ctrlDuck.step().tickSplats.some((s) => s.hitPlayerId === 'h2')) hit = true;
      }
      expect(hit).toBe(true);
    }

    for (const mode of ['off', 'forward'] as const) {
      const world = new MatchWorld(`bunker_duck_${mode}`, 'BunkerDuck', map, 'ctf', {
        lagCompMode: mode,
        lagCompMaxMs: 40,
        ruleset: 'q2_un_nerfed',
      });
      const shooter = world.addPlayer('h1', 'HighPing', false, 1);
      const victim = world.addPlayer('h2', 'Ducker', false, 2);
      shooter.pingMs = 300;
      shooter.pingMeasured = true;
      world.switchMarker(shooter, 'carbine');
      shooter.barrel = 'steel';
      shooter.pmove.origin = [-210, 320, 24.05];
      shooter.pmove.velocity = [0, 0, 0];
      victim.pmove.origin = [-210, 540, 24.05];
      victim.pmove.velocity = [0, 0, 0];

      // Victim stands briefly, then ducks behind the 46u bunker (ducked top z=28)
      for (let t = 0; t < 4; t++) world.step();
      world.applyHumanInput('h2', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: -Math.PI / 2,
        pitch: 0,
        jump: false,
        crouch: true,
        fire: false,
      });
      for (let t = 0; t < 4; t++) world.step();
      expect(victim.pmove.ducked).toBe(true);

      // 300ms RTT shooter fires across the bunker top where victim's head used to be
      world.applyHumanInput('h1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: Math.PI / 2,
        pitch: 0.032,
        jump: false,
        crouch: false,
        fire: true,
      });
      let hits = 0;
      for (let t = 0; t < 30; t++) {
        if (world.step().tickSplats.some((s) => s.hitPlayerId === 'h2')) hits++;
      }

      expect(hits, `duck behind-bunker hits in mode=${mode}`).toBe(0);
      expect(victim.alive, `ducker alive in mode=${mode}`).toBe(true);
    }
  });

  it('rejects client-spoofed 440ms binary/JSON pings and measures SimPlayer.pingMs strictly via server ping challenge', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      let playerId = '';
      let roomId = '';
      let binaryPongCount = 0;
      let serverPingNonce: number | null = null;

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Anti-spoof WS timeout')), 5000);
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'join', name: 'Spoofer', binary: true }));
        });
        ws.on('message', (raw, isBinary) => {
          if (isBinary) {
            const buf = raw instanceof Buffer ? new Uint8Array(raw) : new Uint8Array(raw as ArrayBuffer);
            if (buf[0] === OP_SERVER_PING && serverPingNonce === null) {
              serverPingNonce = decodeServerPing(buf).nonce;
              // Attempt to spoof 440ms via binary ping, JSON ping, and forged client pong nonce
              ws.send(encodeBinaryPing(Date.now(), 440));
              ws.send(encodeBinaryPing(Date.now(), 440));
              ws.send(JSON.stringify({ type: 'ping', clientTimeMs: Date.now(), rttMs: 440 }));
              ws.send(encodeClientPong(0xdeadbeef, Date.now()));
            } else if (buf[0] === OP_BINARY_PONG) {
              binaryPongCount++;
              if (binaryPongCount >= 2 && playerId && roomId) {
                clearTimeout(timeout);
                resolve();
              }
            }
          } else {
            const msg = JSON.parse(String(raw)) as ServerMessage;
            if (msg.type === 'welcome') {
              playerId = msg.playerId;
              roomId = msg.roomId;
            }
          }
        });
        ws.on('error', reject);
      });

      const room = srv.manager.rooms.get(roomId)!;
      const simPlayer = room.world.players.get(playerId)!;
      expect(simPlayer).toBeDefined();
      // Spoof attempts must NEVER touch SimPlayer.pingMs or mark pingMeasured
      expect(simPlayer.pingMs).toBe(0);
      expect(simPlayer.pingMs).not.toBe(440);
      expect(simPlayer.pingMeasured).toBe(false);

      // Now answer the authentic server challenge nonce -> server measures true loopback RTT
      expect(serverPingNonce).not.toBeNull();
      ws.send(encodeClientPong(serverPingNonce!, Date.now()));
      await new Promise((r) => setTimeout(r, 80));

      expect(simPlayer.pingMeasured).toBe(true);
      expect(simPlayer.pingMs).toBeGreaterThanOrEqual(0);
      expect(simPlayer.pingMs).toBeLessThan(200);
      expect(simPlayer.pingMs).not.toBe(440);

      // Sending another spoofed 440ms ping AFTER measurement still cannot corrupt SimPlayer.pingMs
      const measuredBefore = simPlayer.pingMs;
      ws.send(encodeBinaryPing(Date.now(), 440));
      await new Promise((r) => setTimeout(r, 60));
      expect(simPlayer.pingMs).toBe(measuredBefore);
      expect(simPlayer.pingMs).not.toBe(440);

      ws.close();
    } finally {
      await srv.close();
    }
  });
});

describe('Round 4 Bucket A & B — Authentic DP2 Ballistics, Marker Roles & Bank-Shot Grenades', () => {
  it('enforces zero initial crosshair spread, authentic 2250–2750+ u/s velocities, and classic ROF-vs-velocity marker roles', () => {
    const allMarkers = Object.keys(MARKER_PROFILES) as MarkerId[];
    expect(allMarkers.length).toBe(8);

    for (const id of allMarkers) {
      const prof = MARKER_PROFILES[id];
      expect(prof.spreadRad, `${id} spreadRad`).toBe(0);
      expect(prof.baseSpeed, `${id} baseSpeed >= 2250`).toBeGreaterThanOrEqual(2250);
      expect(prof.baseSpeed, `${id} baseSpeed <= 2750`).toBeLessThanOrEqual(2750);
    }

    for (const barrel of Object.values(BARREL_PROFILES)) {
      expect(barrel.spreadMult).toBe(0);
    }

    // Authentic DP2 ROF-vs-velocity hierarchy: automag = fastest ROF / slowest velocity vs autococker / carbine / pgp
    const { automag, autococker, carbine, pgp } = MARKER_PROFILES;
    expect(automag.fireIntervalMs).toBeLessThan(autococker.fireIntervalMs);
    expect(autococker.fireIntervalMs).toBeLessThan(carbine.fireIntervalMs);
    expect(carbine.fireIntervalMs).toBeLessThan(pgp.fireIntervalMs);

    expect(automag.baseSpeed).toBeLessThan(autococker.baseSpeed);
    expect(autococker.baseSpeed).toBeLessThan(carbine.baseSpeed);
    expect(carbine.baseSpeed).toBeLessThan(pgp.baseSpeed);

    // Barrel upgrades increase velocity (reaching 2750+ u/s) and flatten gravity
    expect(BARREL_PROFILES.none.speedMult).toBeLessThan(BARREL_PROFILES.brass.speedMult);
    expect(BARREL_PROFILES.brass.speedMult).toBeLessThan(BARREL_PROFILES.chrome.speedMult);
    expect(BARREL_PROFILES.chrome.speedMult).toBeLessThan(BARREL_PROFILES.steel.speedMult);
    expect(BARREL_PROFILES.steel.gravityMult).toBeLessThan(BARREL_PROFILES.none.gravityMult);
    expect(pgp.baseSpeed * BARREL_PROFILES.steel.speedMult).toBeGreaterThan(2750);

    // Verify deterministic zero-spread launch velocities across repeated shots (standing & crouched)
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('ballistics', 'Ballistics', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const shooter = world.addPlayer('h1', 'Laser', false, 1);
    world.switchMarker(shooter, 'autococker');
    shooter.barrel = 'steel';
    shooter.pmove.origin = [-620, 0, 24.05];
    shooter.pmove.velocity = [0, 0, 0];

    const launchDirs: [number, number, number][] = [];
    const expectedSpeed = autococker.baseSpeed * BARREL_PROFILES.steel.speedMult * RULESET_PRESETS.q2_un_nerfed.ballSpeedMult;

    for (let shot = 0; shot < 4; shot++) {
      world.projectiles.length = 0;
      shooter.nextFireMs = 0;
      world.applyHumanInput('h1', {
        seq: shot + 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0,
        jump: false,
        crouch: shot >= 2, // First 2 standing, last 2 crouched — zero crouch-for-accuracy difference!
        fire: true,
      });
      world.step();
      expect(world.projectiles.length).toBe(1);
      const p = world.projectiles[0];
      const spd = Math.hypot(p.velocity[0], p.velocity[1], p.velocity[2]);
      expect(spd).toBeCloseTo(expectedSpeed, 0);
      launchDirs.push([p.velocity[0] / spd, p.velocity[1] / spd, p.velocity[2] / spd]);
    }

    // Repeated standing shots are bit-for-bit identical in direction (0 random spread)
    expect(launchDirs[0][0]).toBeCloseTo(launchDirs[1][0], 5);
    expect(launchDirs[0][1]).toBeCloseTo(launchDirs[1][1], 5);
    expect(launchDirs[0][2]).toBeCloseTo(launchDirs[1][2], 5);
    // Repeated crouched shots are also bit-for-bit identical in direction (0 random spread)
    expect(launchDirs[2][0]).toBeCloseTo(launchDirs[3][0], 5);
    expect(launchDirs[2][1]).toBeCloseTo(launchDirs[3][1], 5);
    expect(launchDirs[2][2]).toBeCloseTo(launchDirs[3][2], 5);
  });

  it('converges eye-ray cleanly onto crosshair target and guards right-hand bunker muzzle clipping', () => {
    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('converge', 'Converge', map, 'ctf', {
      ruleset: 'q2_un_nerfed',
      lagCompMode: 'off',
    });
    const shooter = world.addPlayer('h1', 'Marksman', false, 1);
    const target = world.addPlayer('h2', 'Target', false, 2);
    world.switchMarker(shooter, 'carbine');
    shooter.barrel = 'steel';

    // Shooter peeks tightly along right-side bunker edge (bunker x in [-440,-360], y in [-110,110])
    // Eye at y=112 clears the bunker face (y=110), while an unguarded right-hand muzzle (y=108) would clip it!
    shooter.pmove.origin = [-456, 112, 24.05];
    shooter.pmove.velocity = [0, 0, 0];
    target.pmove.origin = [-220, 112, 24.05];
    target.pmove.velocity = [0, 0, 0];

    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: true,
    });

    let hitTarget = false;
    for (let t = 0; t < 20; t++) {
      if (world.step().tickSplats.some((s) => s.hitPlayerId === 'h2' && s.shooterId === 'h1')) {
        hitTarget = true;
      }
    }
    expect(hitTarget).toBe(true);
    expect(target.alive).toBe(false);
  });

  it('has ZERO world-X axis bias (N/S vs E/W trajectories symmetric in q2_un_nerfed & orthogonal curve symmetric in classic_dp2_golden)', () => {
    const map = buildBuiltinSpeedballMap();

    // 1. q2_un_nerfed: zero lateral drift across all 4 cardinal directions (E/W/N/S) & identical drop
    const fireCardinal = (
      ruleset: 'q2_un_nerfed' | 'classic_dp2_golden',
      yaw: number,
      ticksInFlight: number,
    ) => {
      const world = new MatchWorld('sym', 'Sym', map, 'ctf', {
        ruleset,
        lagCompMode: 'off',
      });
      const shooter = world.addPlayer('h1', 'AxisTest', false, 1);
      world.switchMarker(shooter, 'automag');
      shooter.barrel = 'none';
      // Open area [-620, 0] has >=180u clearance in all 4 cardinal directions
      shooter.pmove.origin = [-620, 0, 24.05];
      shooter.pmove.velocity = [0, 0, 0];

      world.applyHumanInput('h1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: true,
      });
      world.step();
      expect(world.projectiles.length).toBe(1);
      const b = world.projectiles[0];
      const v0x = b.velocity[0];
      const v0y = b.velocity[1];
      const v0z = b.velocity[2];
      const h0 = Math.hypot(v0x, v0y);
      const fwdX = v0x / h0;
      const fwdY = v0y / h0;
      const rightX = fwdY;
      const rightY = -fwdX;

      // Stop firing and advance ticksInFlight ticks
      world.applyHumanInput('h1', {
        seq: 2,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw,
        pitch: 0,
        jump: false,
        crouch: false,
        fire: false,
      });
      for (let t = 0; t < ticksInFlight; t++) {
        world.step();
      }
      expect(world.projectiles.length).toBe(1);
      const dvx = b.velocity[0] - v0x;
      const dvy = b.velocity[1] - v0y;
      const dvz = b.velocity[2] - v0z;
      const lateralDv = dvx * rightX + dvy * rightY;
      const axialDv = dvx * fwdX + dvy * fwdY;
      return { lateralDv, axialDv, dvz };
    };

    const east = fireCardinal('q2_un_nerfed', 0, 3);
    const west = fireCardinal('q2_un_nerfed', Math.PI, 3);
    const north = fireCardinal('q2_un_nerfed', Math.PI / 2, 3);
    const south = fireCardinal('q2_un_nerfed', -Math.PI / 2, 3);

    for (const res of [east, west, north, south]) {
      expect(Math.abs(res.lateralDv)).toBeLessThan(1e-4);
      expect(Math.abs(res.axialDv)).toBeLessThan(1e-4);
      expect(res.dvz).toBeCloseTo(east.dvz, 4);
    }

    // 2. classic_dp2_golden: mild orthogonal barrel curve is strictly identical across East vs North
    const curveEast = fireCardinal('classic_dp2_golden', 0, 3);
    const curveNorth = fireCardinal('classic_dp2_golden', Math.PI / 2, 3);
    const curveWest = fireCardinal('classic_dp2_golden', Math.PI, 3);
    const curveSouth = fireCardinal('classic_dp2_golden', -Math.PI / 2, 3);

    expect(Math.abs(curveEast.lateralDv)).toBeGreaterThan(0.5);
    expect(curveNorth.lateralDv).toBeCloseTo(curveEast.lateralDv, 2);
    expect(curveWest.lateralDv).toBeCloseTo(curveEast.lateralDv, 2);
    expect(curveSouth.lateralDv).toBeCloseTo(curveEast.lateralDv, 2);
  });

  it('simulates cookable v1.73 bank-shot paint grenades with bounce/detonate events, 36-ball directional burst, and zero lag comp', () => {
    const map = buildBuiltinSpeedballMap();

    // Part A: Cooking shortens remaining fuse cleanly
    const measureDetonateTicks = (cookMs: number): number => {
      const w = new MatchWorld('cook', 'Cook', map, 'ctf', { ruleset: 'classic_dp2_golden' });
      const p = w.addPlayer('h1', 'Cooker', false, 1);
      p.pmove.origin = [-620, 0, 24.05];
      p.pmove.velocity = [0, 0, 0];
      w.applyHumanInput('h1', {
        seq: 1,
        dtMs: 16,
        forward: 0,
        right: 0,
        yaw: 0,
        pitch: 0.15,
        jump: false,
        crouch: false,
        fire: false,
        throwGrenade: true,
        grenadeCookMs: cookMs,
      });
      for (let t = 1; t <= 160; t++) {
        const { tickGrenadeEvents } = w.step();
        if (t === 1) {
          w.applyHumanInput('h1', {
            seq: 2,
            dtMs: 16,
            forward: 0,
            right: 0,
            yaw: 0,
            pitch: 0.15,
            jump: false,
            crouch: false,
            fire: false,
            throwGrenade: false,
          });
        }
        if (tickGrenadeEvents.some((ev) => ev.kind === 'detonate')) {
          return t;
        }
      }
      return -1;
    };

    const uncookedTicks = measureDetonateTicks(0);
    const cookedTicks = measureDetonateTicks(1000);
    expect(uncookedTicks).toBeGreaterThan(85);
    expect(cookedTicks).toBeGreaterThan(25);
    expect(cookedTicks).toBeLessThan(40);
    expect(uncookedTicks - cookedTicks).toBeGreaterThanOrEqual(55);

    // Part B: Bank-shot off West wall (x=-1280, outward normal [+1, 0, 0]) in rewind mode with 300ms ping
    const world = new MatchWorld('bank_gren', 'BankGren', map, 'ctf', {
      ruleset: 'classic_dp2_golden',
      lagCompMode: 'rewind',
      lagCompMaxMs: 40,
    });
    const thrower = world.addPlayer('h1', 'BankPro', false, 1);
    thrower.pingMs = 300;
    thrower.pingMeasured = true;
    thrower.pmove.origin = [-1150, 500, 24.05];
    thrower.pmove.velocity = [0, 0, 0];

    world.applyHumanInput('h1', {
      seq: 1,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: Math.PI, // Aim straight at West wall x=-1280
      pitch: 0.12,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: true,
      grenadeCookMs: 1050, // ~450ms fuse -> bounces off West wall ~200ms in, detonates shortly after
    });

    const throwTick = world.step();
    // NEVER emit detonation event on throw tick!
    expect(throwTick.tickGrenadeEvents.some((ev) => ev.kind === 'detonate')).toBe(false);
    expect(world.grenades.length).toBe(1);
    // Grenades MUST have zero lag comp even under lagCompMode='rewind'
    expect(world.grenades[0].ownerLagMs).toBe(0);

    world.applyHumanInput('h1', {
      seq: 2,
      dtMs: 16,
      forward: 0,
      right: 0,
      yaw: Math.PI,
      pitch: 0.12,
      jump: false,
      crouch: false,
      fire: false,
      throwGrenade: false,
    });

    let bounceEvents = 0;
    let detonateEvents = 0;
    const seenBurstBallIds = new Set<number>();
    let positiveWallNormalCount = 0;
    let tightConeCount = 0;
    let sawBurstSplat = false;

    const maxTicks = Math.ceil(((GRENADE_FUSE_MS + 500) / 1000) * SIM_TICK_RATE);
    for (let t = 0; t < maxTicks; t++) {
      const { tickSplats, tickGrenadeEvents } = world.step();
      for (const ev of tickGrenadeEvents) {
        if (ev.kind === 'bounce') bounceEvents++;
        if (ev.kind === 'detonate') detonateEvents++;
      }
      if (tickSplats.some((s) => s.grenadeBurst && s.shooterId === 'h1')) {
        sawBurstSplat = true;
      }

      // Inspect every newly spawned burst paintball across all 3 micro-burst waves
      for (const proj of world.projectiles) {
        if (seenBurstBallIds.has(proj.id)) continue;
        seenBurstBallIds.add(proj.id);
        // Zero lag comp on every grenade burst pellet!
        expect((proj as unknown as { ownerLagMs: number }).ownerLagMs).toBe(0);
        const spd = Math.hypot(proj.velocity[0], proj.velocity[1], proj.velocity[2]) || 1;
        const dotWallNormal = proj.velocity[0] / spd; // Wall normal is [+1, 0, 0]
        if (dotWallNormal > 0) positiveWallNormalCount++;
        if (dotWallNormal > 0.8) tightConeCount++;
      }
    }

    expect(bounceEvents).toBeGreaterThanOrEqual(1);
    expect(detonateEvents).toBe(1);
    expect(sawBurstSplat).toBe(true);
    // 3 micro-burst waves (20 + 8 + 8 = 36 total bank-shot pellets; allow immediate wall-clipped pellets to reduce visible airborne count only slightly)
    expect(seenBurstBallIds.size).toBeGreaterThanOrEqual(GRENADE_BANK_TOTAL_BALLS - 4);
    expect(seenBurstBallIds.size).toBeLessThanOrEqual(GRENADE_BANK_TOTAL_BALLS);
    // Directional v1.73 bias: 50% tight cone along [+1,0,0] + 50% radial => strong majority move along +X
    expect(positiveWallNormalCount / seenBurstBallIds.size).toBeGreaterThan(0.65);
    expect(tightConeCount / seenBurstBallIds.size).toBeGreaterThanOrEqual(0.45);
  });

  it('round-trips grenadeCookMs, movement reconciliation flags, and grenadeEvents cleanly over the binary codec', () => {
    const encoded = encodeBinaryInput({
      seq: 77,
      dtMs: 16,
      forward: 1,
      right: -1,
      yaw: 0.5,
      pitch: 0.1,
      jump: true,
      crouch: false,
      fire: false,
      throwGrenade: true,
      grenadeCookMs: 1120,
    });
    expect(encoded.byteLength).toBe(20);
    const decoded = decodeBinaryInput(encoded);
    expect(decoded.throwGrenade).toBe(true);
    expect(decoded.grenadeCookMs).toBe(1120);

    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('bin_events', 'BinEvents', map, 'ctf');
    const p = world.addPlayer('h1', 'Blitz', false, 1);
    p.pmove.onGround = true;
    p.pmove.jumpHeld = true;
    p.pmove.rampSliding = false;
    p.pmove.crouchSliding = true;

    const snap = world.buildSnapshot(
      [world.getSummary(8)],
      [],
      [
        { id: 101, kind: 'bounce', origin: [10, 20, 30], color: 'purple' },
        { id: 101, kind: 'detonate', origin: [15, 25, 35], color: 'purple' },
      ],
    );
    const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
    expect(bin[0]).toBe(OP_BINARY_SNAPSHOT);

    const meta = world.buildMetaMessage([world.getSummary(8)]);
    const ctx: BinaryDecodeContext = {
      slotToPlayer: new Map(meta.roster.map((r) => [r.slot, r])),
      flagIds: meta.flagIds,
      roomId: meta.roomId,
      mapName: meta.mapName,
      mapTitle: meta.mapTitle,
      mode: meta.mode,
      teamColors: meta.teamColors,
      pickupMask: meta.pickupMask,
      settings: meta.settings,
    };
    const out = world.buildSnapshot([], []);
    decodeBinarySnapshot(bin, ctx, out);

    const dp = out.players.find((pl) => pl.id === 'h1')!;
    expect(dp.onGround).toBe(true);
    expect(dp.jumpHeld).toBe(true);
    expect(dp.rampSliding).toBe(false);
    expect(dp.crouchSliding).toBe(true);

    expect(out.grenadeEvents.length).toBe(2);
    expect(out.grenadeEvents[0].kind).toBe('bounce');
    expect(out.grenadeEvents[0].color).toBe('purple');
    expect(out.grenadeEvents[1].kind).toBe('detonate');
    expect(out.grenadeEvents[1].origin[0]).toBeCloseTo(15, 2);
  });
});

describe('Round 4 Bucket B — Live Room Preset Switching (update_settings)', () => {
  it('defaults to locked Q2+ Arena / Classic DP2 Golden / lagCompMode=off and updates cleanly over live WebSocket', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      let welcomeSettings: RoomSettings | undefined;
      let updatedSettings: RoomSettings | undefined;
      let postSwitchSettings: RoomSettings | undefined;

      const waitForMsg = <T extends ServerMessage['type']>(
        predicate: (msg: Extract<ServerMessage, { type: T }>) => boolean,
        type: T,
      ): Promise<Extract<ServerMessage, { type: T }>> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${type}`)), 5000);
          const onMessage = (raw: WebSocket.RawData, isBinary: boolean) => {
            if (isBinary) return;
            const msg = JSON.parse(String(raw)) as ServerMessage;
            if (msg.type === type && predicate(msg as Extract<ServerMessage, { type: T }>)) {
              clearTimeout(timer);
              ws.off('message', onMessage);
              resolve(msg as Extract<ServerMessage, { type: T }>);
            }
          };
          ws.on('message', onMessage);
        });

      const welcomePromise = waitForMsg(() => true, 'welcome');
      await new Promise<void>((resolve, reject) => {
        ws.once('error', reject);
        ws.once('open', () => {
          ws.send(JSON.stringify({ type: 'join', name: 'PresetAdmin', binary: true }));
          resolve();
        });
      });

      const welcome = await welcomePromise;
      welcomeSettings = welcome.settings;
      expect(welcomeSettings).toMatchObject(DEFAULT_ROOM_SETTINGS);
      expect(welcomeSettings).toEqual({
        lagCompMode: 'off',
        lagCompMaxMs: 40,
        physicsPreset: 'q2_plus_arena',
        ruleset: 'classic_dp2_golden',
        publicCtfRounds: true,
        scoreLimit: 25,
        timeLimitSec: 360,
      });

      // Live switch to forward lagcomp + pure_q2 + q2_un_nerfed (plus test clamping lagCompMaxMs > MAX_LAG_COMP_MS)
      const metaUpdatePromise = waitForMsg(
        (m) =>
          m.settings.lagCompMode === 'forward' &&
          m.settings.physicsPreset === 'pure_q2' &&
          m.settings.ruleset === 'q2_un_nerfed',
        'meta',
      );
      ws.send(
        JSON.stringify({
          type: 'update_settings',
          settings: {
            lagCompMode: 'forward',
            lagCompMaxMs: 999,
            physicsPreset: 'pure_q2',
            ruleset: 'q2_un_nerfed',
          },
        }),
      );
      const metaAfter = await metaUpdatePromise;
      updatedSettings = metaAfter.settings;
      expect(updatedSettings).toEqual({
        lagCompMode: 'forward',
        lagCompMaxMs: MAX_LAG_COMP_MS,
        physicsPreset: 'pure_q2',
        ruleset: 'q2_un_nerfed',
        publicCtfRounds: true,
        scoreLimit: 25,
        timeLimitSec: 360,
      });

      // HTTP /api/rooms reflects live updated settings immediately
      const roomsRes = (await (await fetch(`http://127.0.0.1:${port}/api/rooms`)).json()) as {
        rooms: { id: string; settings: RoomSettings }[];
      };
      const liveRoom = roomsRes.rooms.find((r) => r.id === welcome.roomId)!;
      expect(liveRoom.settings).toEqual(updatedSettings);

      // Switch to dp2_b48 / dp2_b48_museum / rewind 35ms and verify settings survive switch_map!
      const metaB48Promise = waitForMsg(
        (m) =>
          m.settings.lagCompMode === 'rewind' &&
          m.settings.physicsPreset === 'dp2_b48' &&
          m.settings.ruleset === 'dp2_b48_museum',
        'meta',
      );
      ws.send(
        JSON.stringify({
          type: 'update_settings',
          settings: {
            lagCompMode: 'rewind',
            lagCompMaxMs: 35,
            physicsPreset: 'dp2_b48',
            ruleset: 'dp2_b48_museum',
          },
        }),
      );
      await metaB48Promise;

      const switchWelcomePromise = waitForMsg((m) => m.settings.lagCompMode === 'rewind', 'welcome');
      ws.send(JSON.stringify({ type: 'switch_map', mapName: 'builtin_speedball', mode: 'elim' }));
      const switchWelcome = await switchWelcomePromise;
      postSwitchSettings = switchWelcome.settings;
      expect(postSwitchSettings).toEqual({
        lagCompMode: 'rewind',
        lagCompMaxMs: 35,
        physicsPreset: 'dp2_b48',
        ruleset: 'dp2_b48_museum',
        scoreLimit: 5,
        timeLimitSec: 360,
      });

      ws.close();
    } finally {
      await srv.close();
    }
  });
});

describe('Round 6 Lane G — Exact-DP2 Gameplay & Codec Parity Guardrails', () => {
  it('preserves canonical RoomSettings defaults and effective mode limits/smoke flags', () => {
    expect(getEffectiveSmokeGrenadesEnabled(DEFAULT_ROOM_SETTINGS)).toBe(true);
    expect(getEffectiveSmokeGrenadesEnabled({ ...DEFAULT_ROOM_SETTINGS, smokeGrenadesEnabled: false })).toBe(false);
    expect(getEffectiveScoreLimit('ctf', DEFAULT_ROOM_SETTINGS)).toBe(5);
    expect(getEffectiveScoreLimit('elim', DEFAULT_ROOM_SETTINGS)).toBe(5);
    expect(getEffectiveScoreLimit('duel', DEFAULT_ROOM_SETTINGS)).toBe(5);
    expect(getEffectiveScoreLimit('instagib', DEFAULT_ROOM_SETTINGS)).toBe(25);
    expect(getEffectiveScoreLimit('ctf', { ...DEFAULT_ROOM_SETTINGS, scoreLimit: 9 })).toBe(9);
    expect(getEffectiveTimeLimitSec(DEFAULT_ROOM_SETTINGS)).toBe(600);
    expect(getEffectiveTimeLimitSec({ ...DEFAULT_ROOM_SETTINGS, timeLimitSec: 0 })).toBe(0);
  });

  it('matches Codex SoundBank splatSurfaceForTextureName mappings across canonical DP2 materials', () => {
    expect(splatSurfaceForTextureName('pball/b_brl1')).toBe('barrel');
    expect(splatSurfaceForTextureName('pball/brick_w1')).toBe('brick');
    expect(splatSurfaceForTextureName('pball/grass1_8')).toBe('dirt');
    expect(splatSurfaceForTextureName('pball/grass_01')).toBe('grass');
    expect(splatSurfaceForTextureName('pball/metal_wall')).toBe('metal_thick');
    expect(splatSurfaceForTextureName('pball/metal4_6')).toBe('metal_thin');
    expect(splatSurfaceForTextureName('builtin/crate')).toBe('wood_plank');
    expect(splatSurfaceForTextureName('builtin/wood')).toBe('wood_solid');
    expect(splatSurfaceForTextureName('builtin/concrete')).toBe('default');
  });

  it('keeps 20B fixed binary input (with throwSmoke bit 32) and compact 8-player Round 6 binary snapshots >8x smaller than JSON', () => {
    const inp = encodeBinaryInput({
      seq: 123,
      dtMs: 16,
      forward: 1,
      right: 0,
      yaw: 0,
      pitch: 0,
      jump: false,
      crouch: false,
      fire: false,
      throwSmoke: true,
    });
    expect(inp.byteLength).toBe(20);
    expect((inp[17] & INPUT_BIT_THROW_SMOKE) !== 0).toBe(true);
    expect(decodeBinaryInput(inp).throwSmoke).toBe(true);

    const map = buildBuiltinSpeedballMap();
    const world = new MatchWorld('r6_compact', 'R6Compact', map, 'ctf');
    for (let i = 0; i < 8; i++) world.addPlayer(`p${i}`, `P${i}`, i > 0);
    const snap = world.buildSnapshot([world.getSummary(8)], []);
    const bin = encodeBinarySnapshot(snap, world.playerIdToSlot, true);
    const jsonBytes = Buffer.byteLength(JSON.stringify({ type: 'snapshot', snapshot: snap }), 'utf8');

    // Wave 2 compact layout: 40B header + 8 * 41B players + 2 * 16B flags = 400B when quiet (0B optional tails!)
    expect(bin.byteLength).toBe(400);
    expect(bin.byteLength).toBeLessThan(jsonBytes / 8);
  });
});
