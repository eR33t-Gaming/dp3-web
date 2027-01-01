import { once } from 'node:events';
import WebSocket from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { createDp3Server } from '../apps/server/src/index.js';
import { buildBuiltinSpeedballMap, type Vec3 } from '../packages/bsp/src/index.js';
import {
  MatchWorld, decodeBinaryInput, encodeBinaryInput, traceMarkerShotInto,
  type MarkerHand, type PlayerInputPacket, type ServerMessage,
} from '../packages/sim/src/index.js';

const input: PlayerInputPacket = {
  seq: 1, dtMs: 16, forward: 0, right: 0, yaw: 0, pitch: 0,
  jump: false, crouch: false, fire: true,
};

function setup(x = -1160, y = 265) {
  const world = new MatchWorld('hand', 'Hand', buildBuiltinSpeedballMap(), 'ctf', {
    ruleset: 'q2_un_nerfed', lagCompMode: 'off',
  });
  const player = world.addPlayer('p', 'Shooter', false, 1);
  player.pmove.origin = [x, y, 24.05];
  player.pmove.velocity = [0, 0, 0];
  player.pmove.onGround = true;
  return { world, player };
}

describe('Marker hand on the wire', () => {
  it('keeps the 20-byte layout and every existing button, marker and grenade field', () => {
    const all: PlayerInputPacket = {
      ...input, jump: true, crouch: true, marker: 'carbine',
      throwGrenade: true, throwSmoke: true, grenadeCookMs: 860,
    };
    const legacy = encodeBinaryInput(all);
    expect(legacy).toHaveLength(20);
    expect(legacy[17]).toBe(0x3f);
    expect(encodeBinaryInput({ ...all, hand: 0 })).toEqual(legacy);
    const scratch = decodeBinaryInput(legacy);
    for (const hand of [1, 2, 0] as const) {
      const bytes = encodeBinaryInput({ ...all, hand });
      expect(bytes[17]).toBe(0x3f | (hand << 6));
      expect(decodeBinaryInput(bytes, scratch)).toEqual({ ...all, hand });
      bytes[17] &= 0x3f;
      expect(bytes).toEqual(legacy);
    }
    legacy[17] |= 0xc0;
    expect(decodeBinaryInput(legacy, scratch).hand).toBe(0);
  });

  it('advertises support and honors JSON, binary and legacy input on one connection', async () => {
    const srv = createDp3Server({ pballDir: '__standalone__', enablePersistence: false, maxPlayersPerRoom: 1 });
    srv.ticker.stop(); // Step only after the actual input handler has acknowledged each packet.
    try {
      srv.httpServer.listen(0, '127.0.0.1');
      await once(srv.httpServer, 'listening');
      const addr = srv.httpServer.address();
      if (!addr || typeof addr === 'string') throw Error('No test port');
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
      let welcome: Extract<ServerMessage, { type: 'welcome' }> | undefined;
      ws.on('message', (raw, binary) => {
        if (binary) return;
        const message: ServerMessage = JSON.parse(String(raw));
        if (message.type === 'welcome') welcome = message;
      });
      await once(ws, 'open');
      ws.send(JSON.stringify({ type: 'join', name: 'HandQA', createNew: true, binary: false }));
      await vi.waitFor(() => expect(welcome?.markerHandVersion).toBe(1));
      const world = srv.manager.rooms.get(welcome!.roomId)!.world;
      const p = world.players.get(welcome!.playerId)!;
      world.roundCountdownMs = 0;
      for (const [seq, hand, expectedY] of [[1, 2, 265], [2, 1, 269], [3, undefined, 261]] as const) {
        p.pmove.origin = [-1160, 265, 24.05];
        p.pmove.velocity = [0, 0, 0];
        p.nextFireMs = 0;
        const pkt = { ...input, seq, hand };
        ws.send(seq === 1 ? JSON.stringify({ type: 'input', input: pkt }) : encodeBinaryInput(pkt));
        await vi.waitFor(() => expect(p.lastAckSeq).toBe(seq));
        const shot = world.step().tickShotEvents.find(e => e.shooterId === p.id);
        expect(shot?.origin[1]).toBe(expectedY);
      }
      ws.close();
    } finally {
      await srv.close();
    }
  });

  it('falls back to right for missing or malformed input, even after a centered shot', () => {
    for (const value of [undefined, null, '2', -1, 1.5, 3, 66, NaN]) {
      const pkt = { ...input, hand: value as MarkerHand };
      expect(decodeBinaryInput(encodeBinaryInput(pkt)).hand).toBe(0);
      const { world } = setup();
      world.applyHumanInput('p', { ...input, hand: 2 });
      world.applyHumanInput('p', { ...pkt, seq: 2 });
      expect(world.step().tickShotEvents[0].origin[1]).toBe(261);
    }
  });
});

describe('Handed marker launch and cover', () => {
  it.each([0, 1, 2] as const)('matches prediction and the authoritative shot for hand %i across view angles', hand => {
    for (const yaw of [0, Math.PI / 2, -2.7, Math.PI]) {
      const { world, player } = setup(-650, 265);
      const pkt = decodeBinaryInput(encodeBinaryInput({ ...input, yaw, pitch: 0.22, hand, crouch: true }));
      world.applyHumanInput('p', pkt);
      const event = world.step().tickShotEvents[0];
      const origin: Vec3 = [0, 0, 0], dir: Vec3 = [0, 0, 0];
      traceMarkerShotInto(world.collider, [], player.pmove, pkt.yaw, pkt.pitch, hand, origin, dir);
      expect(event.origin).toEqual(origin);
      expect(event.dir).toEqual(dir);
      const dx = origin[0] - player.pmove.origin[0], dy = origin[1] - player.pmove.origin[1];
      expect(dx * Math.sin(pkt.yaw) - dy * Math.cos(pkt.yaw)).toBeCloseTo([4, -4, 0][hand], 9);
      expect(origin[2] - player.pmove.origin[2] - player.pmove.eyeHeight).toBeCloseTo(18 * Math.sin(pkt.pitch) - 2, 9);
      if (hand === 2) expect(dir[0] * Math.sin(pkt.yaw) - dir[1] * Math.cos(pkt.yaw)).toBeCloseTo(0, 9);
    }
  });

  it('keeps a short hand 2 tap centered through free flight even if the release arrives in the same tick', () => {
    const { world } = setup();
    world.applyHumanInput('p', { ...input, hand: 2 });
    world.applyHumanInput('p', { ...input, seq: 2, fire: false, hand: 0 });
    const shot = world.step().tickShotEvents[0];
    expect(shot.origin[1]).toBe(265);
    expect(shot.dir[1]).toBe(0);
    for (let t = 0; t < 20; t++) {
      expect(world.projectiles[0].origin[1]).toBe(265);
      expect(world.step().tickShotEvents).toHaveLength(0);
    }
  });

  it('guards both bunker edges and leaves a clear centered shot alone', () => {
    // Bunker face at x=-440, edges y=+/-110. Only the near-side hand intersects it.
    for (const side of [-1, 1]) {
      for (const hand of [0, 1, 2] as const) {
        const { world } = setup(-456, 112 * side);
        world.applyHumanInput('p', { ...input, hand });
        const shot = world.step().tickShotEvents[0];
        const blocked = hand === (side === 1 ? 0 : 1);
        expect(shot.origin[0]).toBe(blocked ? -450 : -438);
        expect(shot.origin[1]).toBe(112 * side + (blocked ? 0 : [-4, 4, 0][hand]));
      }
    }
  });

  it('respects off-axis and point-blank dynamic cover', () => {
    const { world, player } = setup();
    const muzzle: Vec3 = [0, 0, 0], dir: Vec3 = [0, 0, 0];
    const door = { id: 'd', mins: [-1145, 267, 0] as Vec3, maxs: [-1140, 280, 64] as Vec3, velocityZ: 0 };
    traceMarkerShotInto(world.collider, [door], player.pmove, 0, 0, 1, muzzle, dir);
    expect(muzzle.slice(0, 2)).toEqual([-1154, 265]);
    traceMarkerShotInto(world.collider, [door], player.pmove, 0, 0, 2, muzzle, dir);
    expect(muzzle.slice(0, 2)).toEqual([-1142, 265]);
    door.mins = [-1156, 255, 0];
    for (const hand of [0, 1, 2] as const) {
      traceMarkerShotInto(world.collider, [door], player.pmove, 0, 0, hand, muzzle, dir);
      expect(muzzle.slice(0, 2)).toEqual([-1158, 265]);
      expect(dir).toEqual([1, 0, 0]);
    }
  });
});
