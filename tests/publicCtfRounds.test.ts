import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap, type TeamId } from '../packages/bsp/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { GameRoom } from '../apps/server/src/roomManager.js';
import {
  MatchWorld,
  PUBLIC_CTF,
  SIM_TICK_RATE,
  buildPublicRoomSettings,
  buildScrimRoomSettings,
  type SimPlayer,
} from '../packages/sim/src/index.js';

function field(options: { teams?: 2 | 4; double?: boolean; limit?: number; name?: string } = {}) {
  const map = buildBuiltinSpeedballMap();
  if (options.name) map.name = options.name;
  map.activeTeamCount = options.teams ?? 2;
  if (options.double) map.flags.push({ id: 'high', team: 2, origin: [1080, 160, 96] });
  const settings = buildPublicRoomSettings('ctf', { scoreLimit: options.limit });
  return new MatchWorld('room-1', 'Public', map, 'ctf', settings);
}

function join(world: MatchWorld, team: TeamId, bot = true) {
  const name = 'p' + world.players.size;
  const p = world.addPlayer(name, name, bot, team);
  p.pmove.origin = [-400 + 120 * world.players.size, 260, 24.05];
  return p;
}

// Drive the real elimination pipeline, including simultaneous tags and drops.
function fall(...players: SimPlayer[]) {
  for (const p of players) p.pmove.origin = [0, 0, -900];
}

function grab(world: MatchWorld, carrier: SimPlayer, index = 1) {
  carrier.pmove.origin = [...world.flags[index].homeOrigin];
  world.step();
  expect(carrier.carryingFlagId).toBe(world.flags[index].id);
}

function nextRound(world: MatchWorld) {
  for (let i = 0; i < 256 && world.roundState === 'intermission'; i++) world.step();
  expect(world.roundState).toBe('active');
}

describe('Public CTF rounds', () => {
  it.each([true, false])('clears grounded tags but keeps real gear usable for 25 seconds (bot = %s)', isBot => {
    const world = field({ name: 'airtime' });
    world.updateSettings({ ruleset: 'q2_un_nerfed', lagCompMode: 'off' });
    const shooter = join(world, 1, false);
    const target = join(world, 2, isBot);
    const teammate = join(world, 2);
    teammate.pmove.origin = [520, -260, 24.05];
    shooter.pmove.origin = [-420, 260, 24.05];
    target.pmove.origin = [-220, 260, 24.05];
    world.switchMarker(target, 'autococker');
    target.barrel = 'steel';
    target.hopperMax = 200;
    world.switchMarker(shooter, 'carbine');
    shooter.barrel = 'steel';
    const packet = { seq: 1, dtMs: 16, forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false };
    world.applyHumanInput(shooter.id, { ...packet, fire: true });
    for (let t = 0; t < 20 && target.alive; t++) world.step();
    world.applyHumanInput(shooter.id, { ...packet, seq: 2, fire: false });
    expect(target.alive).toBe(false);
    expect(target.eliminatedPose).toBe('hands_up');
    expect(target.respawnAtMs - world.serverTimeMs).toBe(30_000);
    const items = () => world.buildSnapshot([], []).droppedItems!;
    expect(items().map(d => d.kind).sort()).toEqual(['barrel', 'co2', 'hopper', 'marker']);
    expect(items().every(d => d.ttlMs === 25_000)).toBe(true);
    const expiresAtMs = world.serverTimeMs + 25_000;
    for (let t = 0; t < 23; t++) world.step();
    expect(target.eliminatedPose).toBe('hands_up');
    world.step();
    expect(target.eliminatedPose).toBe('none');
    expect(target.dynRef.alive).toBe(false);
    // Collect one real item on the last playable tick. The others expire one tick later.
    for (let t = 24; t < 25 * SIM_TICK_RATE - 2; t++) world.step();
    const barrel = items().find(d => d.kind === 'barrel')!;
    teammate.barrel = 'none';
    teammate.pmove.origin = [barrel.origin[0], barrel.origin[1], 24.05];
    world.step();
    expect(teammate.barrel).toBe('steel');
    expect(items().some(d => d.id === barrel.id)).toBe(false);
    expect(items().length).toBeGreaterThan(0);
    expect(items().every(d => d.ttlMs === expiresAtMs - world.serverTimeMs)).toBe(true);
    world.step();
    expect(world.serverTimeMs).toBe(expiresAtMs);
    expect(items()).toHaveLength(0);
    expect(target.alive).toBe(false);
    expect(target.respawnAtMs - world.serverTimeMs).toBe(5000);
    expect(shooter.kills).toBe(1);
    expect(world.dropItem(shooter.id, 'barrel')).toBe(true);
    expect(items()[0]).toMatchObject({ kind: 'barrel', ttlMs: 25_000 });
  });

  it('resolves the last marker hit as a wipe and preserves individual stats across the reset', () => {
    const world = field();
    world.updateSettings({ ruleset: 'q2_un_nerfed' });
    const shooter = join(world, 1, false);
    const target = join(world, 2);
    shooter.pmove.origin = [-420, 260, 24.05];
    target.pmove.origin = [-220, 260, 24.05];
    world.switchMarker(shooter, 'carbine');
    shooter.barrel = 'steel';
    const packet = { seq: 1, dtMs: 16, forward: 0, right: 0, yaw: 0, pitch: 0, jump: false, crouch: false };
    world.applyHumanInput(shooter.id, { ...packet, fire: true });
    for (let t = 0; t < 20 && target.alive; t++) world.step();
    world.applyHumanInput(shooter.id, { ...packet, seq: 2, fire: false });
    expect(world.scores[1]).toBe(1);
    expect(world.roundState).toBe('intermission');
    expect(world.projectiles).toHaveLength(0);
    nextRound(world);
    expect(shooter.kills).toBe(1);
    expect(target.deaths).toBe(1);
    expect(shooter.captures).toBe(0);
  });

  it('does not shorten a tag when the player watches briefly and then rejoins', () => {
    const world = field();
    const player = join(world, 1, false);
    join(world, 1);
    join(world, 2);
    fall(player);
    world.step();
    const due = player.respawnAtMs;
    expect(world.joinTeam(player.id, 0)).toBe(true);
    world.step();
    expect(world.joinTeam(player.id, 1)).toBe(true);
    expect(player.alive).toBe(false);
    expect(player.respawnAtMs).toBe(due);
    for (let i = 0; i < 800 && world.serverTimeMs < due; i++) world.step();
    expect(player.alive).toBe(true);
  });

  it('keeps a returning player on the same clock as their team, even after a tab refresh', () => {
    class PracticeField extends MapRepository {
      override listCatalog() { return []; }
    }
    const room = new GameRoom('room-1', 'CTF', new PracticeField(), 'builtin_speedball', 'ctf');
    const conn = { id: 'first', send() {} };
    const grant = room.joinHuman(conn, 'Guest', false)!;
    const world = room.world;
    const p = world.players.get(conn.id)!;
    fall(p);
    world.step();
    const due = p.respawnAtMs;
    expect(due - world.serverTimeMs).toBe(10000);
    room.removeHuman(conn.id);
    for (let t = 0; t < 64; t++) world.step();
    const newConn = { id: 'second', send() {} };
    room.joinHuman(newConn, 'Guest', false, undefined, grant.ticket);
    expect(newConn.id).toBe(conn.id);
    const back = world.players.get(conn.id)!;
    expect(back.deaths).toBe(1);
    expect(back.alive).toBe(false);
    expect(back.dynRef.alive).toBe(false);
    expect(back.respawnAtMs).toBe(due);
    for (let i = 0; i < 640 && world.serverTimeMs < due; i++) world.step();
    expect(back.alive).toBe(true);
  });

  it('holds late joins for the reset and clears previous tags for disconnected players', () => {
    const world = field();
    const gone = join(world, 1, false);
    join(world, 1);
    const loser = join(world, 2);
    fall(gone);
    world.step();
    expect(gone.respawnAtMs).toBeGreaterThan(0);
    world.removePlayer(gone.id);
    fall(loser);
    world.step();
    expect(world.roundState).toBe('intermission');
    const late = world.addPlayer('new', 'Late', false, 2);
    expect(late.alive).toBe(false);
    nextRound(world);
    expect(late.alive).toBe(true);
    expect(world.addPlayer(gone.id, gone.name, false, 1).alive).toBe(true);
  });

  it('lets both humans and bots return on the public clock while a teammate survives', () => {
    const world = field();
    const human = join(world, 1, false);
    const bot = join(world, 1);
    join(world, 1);
    join(world, 2);
    fall(human, bot);
    world.step();
    const t = world.tick;
    expect(world.roundState).toBe('active');
    expect(world.scores).toEqual({ 1: 0, 2: 0 });
    for (const p of [human, bot]) {
      expect(p.respawnAtMs - world.serverTimeMs).toBe(PUBLIC_CTF.respawnMs);
    }
    for (let i = 1; i < PUBLIC_CTF.respawnMs * 64 / 1000; i++) world.step();
    expect(bot.alive || human.alive).toBe(false);
    world.step();
    expect(world.tick - t).toBe(PUBLIC_CTF.respawnMs * 64 / 1000);
    expect(bot.alive && human.alive).toBe(true);
    expect(world.roundNumber).toBe(1);
  });

  it('scores a clean wipe once, skips outstanding respawns and reopens play with everyone', () => {
    const world = field();
    const winner = join(world, 1, false);
    const first = join(world, 2);
    const last = join(world, 2);
    fall(first);
    world.step();
    expect(first.respawnAtMs).toBeGreaterThan(0);
    winner.pmove.origin = [-320, 260, 61];
    winner.pmove.onGround = false;
    winner.pmove.velocity = [160, 0, -30];
    fall(last);
    world.step();
    expect(world.roundState).toBe('intermission');
    expect(world.matchOver).toBe(false);
    expect(world.scores).toEqual({ 1: 1, 2: 0 });
    expect(world.buildSnapshot([], []).players.every(p => p.respawnMs === 0)).toBe(true);
    expect(world.buildSnapshot([], []).announcements.at(-1)).toMatchObject({ kind: 'round' });
    const time = world.matchElapsedMs;
    for (let i = 0; i < 48; i++) world.step();
    expect(winner.pmove.onGround).toBe(true);
    expect(Math.hypot(...winner.pmove.velocity)).toBe(0);
    expect(winner.alive).toBe(true);
    nextRound(world);
    expect(world.matchElapsedMs).toBe(time);
    expect(world.roundNumber).toBe(2);
    expect([winner, first, last].every(p => p.alive)).toBe(true);
    expect(first.deaths).toBe(1);
    expect(world.droppedItems).toHaveLength(0);
    expect(world.scores).toEqual({ 1: 1, 2: 0 });
  });

  it.each([1, 2])('scores the wipe plus three for each of %i held enemy flags', count => {
    const world = field({ double: count === 2 });
    const runner = join(world, 1);
    const opponent = join(world, 2);
    grab(world, runner);
    if (count === 2) grab(world, join(world, 1), 2);
    fall(opponent);
    world.step();
    expect(world.scores[1]).toBe(1 + 3 * count);
    expect(runner.captures).toBe(0);
    expect(world.roundState).toBe('intermission');
    nextRound(world);
    expect(world.flags.every(f => f.state === 'home' && !f.carrierId)).toBe(true);
    expect(runner.carryingFlagId).toBeNull();
    expect(world.scores[1]).toBe(1 + 3 * count);
  });

  it('does not pay the hold bonus for a flag lost on the last tick or a neutral flag', () => {
    for (const neutral of [false, true]) {
      const world = field();
      const runner = join(world, 1);
      join(world, 1);
      const last = join(world, 2);
      if (neutral) world.flags[1].team = 0;
      grab(world, runner);
      if (!neutral) fall(runner);
      fall(last);
      world.step();
      expect(world.scores[1]).toBe(1);
    }
  });

  it('gives five per cap with no round reset or extra capture count', () => {
    const world = field();
    const runner = join(world, 1);
    join(world, 2);
    for (let c = 1; c <= 5; c++) {
      grab(world, runner);
      runner.pmove.origin = [-1080, 0, 96];
      world.step();
      expect(world.scores[1]).toBe(5 * c);
      expect(runner.captures).toBe(c);
      expect(runner.carryingFlagId).toBeNull();
      expect(world.roundNumber).toBe(1);
      expect(world.roundState).toBe(c === 5 ? 'intermission' : 'active');
      expect(world.matchOver).toBe(c === 5);
    }
    expect(world.voteState?.kind).toBe('intermission');
  });

  it('settles a simultaneous cap before the wipe without paying a second hold bonus', () => {
    const world = field();
    const runner = join(world, 1);
    const other = join(world, 2);
    grab(world, runner);
    runner.pmove.origin = [-1080, 0, 96];
    fall(other);
    world.step();
    expect(world.scores[1]).toBe(6);
    expect(runner.captures).toBe(1);
    expect(world.roundState).toBe('intermission');
  });

  it('ends the match at a custom point limit and never starts an extra round', () => {
    const world = field({ limit: 4 });
    const runner = join(world, 1);
    const opponent = join(world, 2);
    grab(world, runner);
    fall(opponent);
    world.step();
    expect(world.matchOver).toBe(true);
    for (let i = 0; i < 180; i++) world.step();
    expect(world.scores[1]).toBe(4);
    expect(world.roundNumber).toBe(1);
  });

  it('awards nothing for a double knockout, a spectator switch or an empty team', () => {
    const world = field();
    const a = join(world, 1);
    const b = join(world, 2, false);
    fall(a, b);
    world.step();
    expect(world.roundState).toBe('intermission');
    expect(world.scores).toEqual({ 1: 0, 2: 0 });
    nextRound(world);
    world.joinTeam(b.id, 0);
    world.step();
    expect(world.roundState).toBe('active');
    world.removePlayer(b.id);
    fall(a);
    world.step();
    expect(world.roundState).toBe('active');
    expect(world.scores).toEqual({ 1: 0, 2: 0 });
  });

  it('waits for a single surviving team on four-team maps', () => {
    const world = field({ teams: 4 });
    const a = join(world, 1);
    const b = join(world, 2);
    const c = join(world, 3);
    join(world, 4);
    fall(a, b);
    world.step();
    expect(world.roundState).toBe('active');
    fall(c);
    world.step();
    expect(world.roundState).toBe('intermission');
    expect(world.scores).toEqual({ 1: 0, 2: 0, 3: 0, 4: 1 });
  });

  it('keeps the scoring format server-owned across settings changes and scrims', () => {
    const pub = field();
    pub.updateSettings({ ruleset: 'q2_un_nerfed', publicCtfRounds: undefined });
    expect(pub.settings.publicCtfRounds).toBe(true);
    const settings = buildScrimRoomSettings('ctf', { publicCtfRounds: true });
    const world = new MatchWorld('scrim', 'Scrim', buildBuiltinSpeedballMap(), 'ctf', settings);
    world.updateSettings({ publicCtfRounds: true });
    expect(world.settings.publicCtfRounds).toBeUndefined();
    const runner = join(world, 1);
    const other = join(world, 2);
    grab(world, runner);
    runner.pmove.origin = [-1080, 0, 96];
    fall(other);
    world.step();
    expect(world.scores[1]).toBe(1);
    expect(world.roundState).toBe('active');
    expect(other.respawnAtMs - world.serverTimeMs).toBe(2000);
  });
});
