import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BspMapData, buildBuiltinSpeedballMap } from '../packages/bsp/src/index.js';
import { BotDirector } from '../packages/bots/src/index.js';
import {
  BinaryDecodeContext,
  MatchWorld,
  RULESET_PRESETS,
  SIM_TICK_RATE,
  decodeBinarySnapshot,
  encodeBinarySnapshot,
} from '../packages/sim/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';

const PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');
const MATCH_SEC = 360;
const RETAIL_MAPS = ['pbcup', 'castle1', 'airtime', 'pbcup_sassault', 'shazam33'];

/** Plays 8-bot CTF matches (varying the warm-up offset per match) and totals grabs + captures. */
function playBotCtf(name: string, map: BspMapData, warmups: number[]): { grabs: number; caps: number } {
  let grabs = 0;
  let caps = 0;
  for (const warm of warmups) {
    const world = new MatchWorld(`caps_${name}_${warm}`, name, map, 'ctf');
    const bots = new BotDirector(world);
    for (let t = 0; t < warm; t++) world.step();
    for (let i = 0; i < 8; i++) world.addPlayer(`cap_${i}`, bots.nextBotCallsign(), true);
    const carriers = new Map<string, string | null>();
    const captures = new Map<string, number>();
    for (let t = 0; t < SIM_TICK_RATE * MATCH_SEC; t++) {
      bots.updateBots();
      world.step();
      for (const f of world.flags) {
        if (f.carrierId && carriers.get(f.id) !== f.carrierId) grabs++;
        carriers.set(f.id, f.carrierId);
      }
      for (const p of world.players.values()) {
        caps += Math.max(0, p.captures - (captures.get(p.id) ?? 0));
        captures.set(p.id, p.captures);
      }
    }
  }
  return { grabs, caps };
}

describe('Bot CTF flag play', () => {
  it('sends the full classic CTF respawn countdown to clients without clamping', () => {
    const world = new MatchWorld('respawn_codec', 'RespawnCodec', buildBuiltinSpeedballMap(), 'ctf');
    const p = world.addPlayer('h1', 'Waiting', false);
    const waitMs = RULESET_PRESETS.classic_dp2_golden.ctfRespawnMs;
    p.alive = false;
    p.respawnAtMs = world.serverTimeMs + waitMs;
    const bin = encodeBinarySnapshot(world.buildSnapshot([], []), world.playerIdToSlot, true);
    const meta = world.buildMetaMessage([]);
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
    out.players[0].respawnMs = 0;
    decodeBinarySnapshot(bin, ctx, out);
    expect(out.players[0].respawnMs).toBe(waitMs);
  });

  it('bots grab and capture flags on the built-in map', () => {
    const { grabs, caps } = playBotCtf('builtin_speedball', buildBuiltinSpeedballMap(), [0]);
    expect(grabs).toBeGreaterThan(0);
    expect(caps).toBeGreaterThan(0);
  }, 120_000);

  for (const name of RETAIL_MAPS) {
    it.skipIf(!fs.existsSync(`${PBALL_DIR}/maps/${name}.bsp`))(
      `bots reach the enemy flag on ${name}`,
      () => {
        const map = new MapRepository(PBALL_DIR).getMap(name);
        const { grabs, caps } = playBotCtf(name, map, [0, 37, 74]);
        console.log(`${name}: ${grabs} grabs, ${caps} captures`);
        expect(grabs, `${name} flag grabs`).toBeGreaterThan(2);
      },
      120_000,
    );
  }
});
