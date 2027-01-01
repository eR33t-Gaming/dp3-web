import { afterEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createDp3Server } from '../apps/server/src/index.js';
import { PlayerIdentity, readSession, SESSION_COOKIE, type IdentityOptions } from '../apps/server/src/playerIdentity.js';
import { configuredIdentity, listenForAlex } from '../apps/server/src/identityApi.js';
import { GUEST_REJOIN_MS, MatchRejoins } from '../apps/server/src/matchRejoins.js';
import type { ServerMessage, SimPlayer } from '../packages/sim/src/index.js';

const guildId = '111111111111111111';
const ownerId = '222222222222222222';
const otherId = '333333333333333333';
const origin = 'https://play.example.test';
const dirs: string[] = [];
function config(): IdentityOptions {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-id-'));
  dirs.push(dir);
  return { dir, ownerId, guildId, origin };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function cookieValue(line: string) { return line.split(';')[0]; }
const noRecord = { kills: 0, deaths: 0, captures: 0, returns: 0, assists: 0, bestStreak: 0 };

describe('DP3 protected callsigns', () => {
  it('reserves both owner names before the first link, including common lookalikes', () => {
    const ids = new PlayerIdentity(config());
    for (const name of ['[eR33t]Blitz', 'BLITZ', 'b l i t z', '[eR33t]bL1Tz', 'Bli_tz', '[fake]blitz',
      'Blitz!', '|Blitz|', '!Bl!tz!', 'BLITZ[clan]', '[tag][xx]bL1tZ', '[eR33t]Blitz!!',
      'Βlitz', 'Бlitz', 'Ｂｌｉｔｚ', 'Bli\u200Btz', '^1Blitz', 'Bl|tz', 'BliT2', 'Bli\u202Etz', '[BOT] Test']) {
      expect(() => ids.resolve(undefined, name), name).toThrow();
    }
    expect(ids.resolve(undefined, 'Blitzkrieg').name).toBe('Blitzkrieg');
    expect(ids.resolve(undefined, 'Paintball-42').account).toBeUndefined();
    expect(() => ids.issue(ownerId, guildId)).toThrow();
    expect(() => ids.issue(guildId, 42)).toThrow();
    const code = ids.issue(guildId, otherId);
    expect(() => ids.redeem(code, 'Blitz', 'peer')).toThrow(/protected/);
    const sess = readSession(cookieValue(ids.redeem(code, 'Sparks', 'peer')));
    expect(ids.resolve(sess, 'Blitz').name).toBe('Sparks');
    expect(() => ids.resolve(undefined, 'sPaRkS')).toThrow(/protected/);
    expect(() => ids.resolve(undefined, '|Sparks|')).toThrow(/protected/);
    expect(() => ids.redeem(code, 'Another', 'peer')).toThrow(/expired/);
    expect(JSON.stringify(ids.publicProfile(sess))).not.toContain(otherId);
  });

  it('survives a server restart, revokes logout, expires at 30 days and never stores the raw code or cookie', () => {
    let now = 1_800_000_000_000;
    const settings = config();
    const ids = new PlayerIdentity(settings, () => now);
    const code = ids.issue(guildId, ownerId);
    const line = ids.redeem(code.toLowerCase().replace(/-/g, ''), 'a guest name', 'peer');
    expect(line).toMatch(/^__Host-dp3=[\w-]{43}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000$/);
    const raw = cookieValue(line);
    const key = readSession(raw);
    expect(readSession(raw + '; ' + raw)).toBeUndefined();
    const data = fs.readFileSync(path.join(settings.dir, 'players.json'), 'utf8');
    for (const secret of [raw.split('=')[1], code, ownerId]) expect(data).not.toContain(secret);
    const again = new PlayerIdentity(settings, () => now);
    expect(again.resolve(key, 'Override').name).toBe('[eR33t]Blitz');
    expect(again.resolve(key, 'BLITZ').name).toBe('Blitz');
    expect(again.publicProfile(key)).toMatchObject({ linked: true, aliases: ['[eR33t]Blitz', 'Blitz'] });
    now += 30 * 86400_000 - 1;
    expect(again.account(key)).toBeTruthy();
    now++;
    expect(again.account(key)).toBeUndefined();
    const newCode = again.issue(guildId, ownerId);
    const second = readSession(cookieValue(again.redeem(newCode, 'ignored', 'peer')));
    again.logout(second);
    expect(new PlayerIdentity(settings, () => now).account(second)).toBeUndefined();
    expect(() => again.resolve(second, '[eR33t]Blitz')).toThrow(/protected/);
  });

  it('replaces codes, expires them after five minutes, and bounds guesses', () => {
    let now = 100000;
    const ids = new PlayerIdentity(config(), () => now);
    const prior = ids.issue(guildId, ownerId);
    expect(() => ids.issue(guildId, ownerId)).toThrow(/wait/);
    now += 30000;
    const next = ids.issue(guildId, ownerId);
    expect(() => ids.redeem(prior, 'Blitz', 'a')).toThrow(/expired/);
    now += 300000;
    expect(() => ids.redeem(next, 'Blitz', 'a')).toThrow(/expired/);
    const code = ids.issue(guildId, ownerId);
    for (let i = 0; i < 10; i++) expect(() => ids.redeem('wrong', '', 'b')).toThrow(/invalid/);
    expect(() => ids.redeem(code, 'Blitz', 'b')).toThrow(/attempts/);
    expect(ids.redeem(code, 'Blitz', 'c')).toContain(SESSION_COOKIE);
  });

  it('keeps a non-owner claim bound to the same Discord account on a different browser', () => {
    const opts = config();
    let ids = new PlayerIdentity(opts);
    const original = ids.issue(guildId, otherId);
    ids.redeem(original, 'Blue-Jay', 'a');
    ids = new PlayerIdentity(opts);
    const code = ids.issue(guildId, '444444444444444444');
    expect(() => ids.redeem(code, 'Blue Jay', 'a')).toThrow(/protected/);
    const again = ids.issue(guildId, otherId);
    const line = ids.redeem(again, 'New Name', 'b');
    expect(ids.publicProfile(readSession(cookieValue(line)))).toMatchObject({ name: 'Blue-Jay' });
    expect(() => ids.resolve(undefined, 'bluejay')).toThrow();
  });

  it('refuses incomplete configuration or a malformed registry rather than silently opening names', () => {
    expect(configuredIdentity({})).toBeUndefined();
    expect(() => configuredIdentity({ DP3_IDENTITY_DIR: '/tmp/no' })).toThrow();
    const opts = config();
    fs.writeFileSync(path.join(opts.dir,'players.json'), '{}', { mode: 0o600 });
    expect(() => new PlayerIdentity(opts)).toThrow();
  });
});

type Server = ReturnType<typeof createDp3Server>;
type Welcome = Extract<ServerMessage, { type: 'welcome' }>;
async function serve() {
  const server = createDp3Server({ identity: config(), pballDir: '', enablePersistence: false });
  server.httpServer.listen(0,'127.0.0.1');
  await once(server.httpServer,'listening');
  const port = (server.httpServer.address() as AddressInfo).port;
  const sockets: WebSocket[] = [];
  const open = async (cookie?: string) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws', {
      origin, headers: { Host: new URL(origin).host, ...(cookie ? { Cookie: cookie } : {}) },
    });
    sockets.push(ws);
    await once(ws,'open');
    return ws;
  };
  const join = (ws: WebSocket, name: string, fields = {}) => new Promise<Welcome>((resolve,reject) => {
    function handler(data: WebSocket.RawData, binary: boolean) {
      if (binary) return;
      const r: ServerMessage = JSON.parse(data.toString());
      if (r.type !== 'error' && r.type !== 'welcome') return;
      ws.off('message',handler);
      if (r.type === 'error') reject(new Error(r.message));
      else resolve(r);
    }
    ws.on('message',handler);
    ws.send(JSON.stringify({ type:'join', name, mapName:'builtin_speedball', binary:true, ...fields }));
  });
  const close = async () => {
    for (const ws of sockets) ws.terminate();
    await server.close();
  };
  return { server, port, open, join, close };
}

async function leave(server: Server, ws: WebSocket, w: Welcome) {
  const gone = once(ws, 'close');
  ws.close(); await gone;
  const room = server.manager.rooms.get(w.roomId)!;
  // The local close event can precede the server's matching close callback.
  await vi.waitFor(() => expect(room.clients.has(w.playerId)).toBe(false), { interval: 5 });
  return room;
}

function route(port: number | string, endpoint: string, body?: object | string, headers: http.OutgoingHttpHeaders = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; data: Record<string, unknown> }>((resolve, reject) => {
    const request = http.request({
      ...(typeof port === 'string' ? { socketPath: port } : { host: '127.0.0.1', port }),
      path: endpoint, method: body === undefined ? 'GET' : 'POST', agent: false,
      headers: { Host: new URL(origin).host, Origin: origin, 'Content-Type': 'application/json', ...headers },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', part => { raw += part; });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode!, headers: res.headers, data: JSON.parse(raw) }); }
        catch (e) { reject(e); }
      });
    });
    request.on('error', reject);
    request.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}

describe('identity transport', () => {
  it('credits a linked reconnect once, shares both aliases, and keeps the account out of recaps', async () => {
    const { server, port, open, join, close } = await serve();
    try {
      server.ticker.stop(); // Finish rounds deterministically, independent of bot timing.
      const ids = server.identity!;
      const cookie = cookieValue(ids.redeem(ids.issue(guildId, ownerId), 'Blitz', 'local'));
      const endpoint = '/api/players/blitz';
      expect((await route(port, endpoint)).status).toBe(404);
      expect((await route(port, endpoint, undefined, { Cookie: cookie })).data.stats).toMatchObject({ matches: 0 });
      expect((await route(port, endpoint, { kills: 100 })).status).toBe(405);
      const first = await open(cookie);
      const w = await join(first, '[eR33t]Blitz');
      const room = server.manager.rooms.get(w.roomId)!;
      const player = room.world.players.get(w.playerId)!;
      const victim = [...room.world.players.values()].find(p => p.team !== player.team)!;
      const tag = (name: string) => room.analytics.recordKill({
        killerId: w.playerId, killerName: name, killerTeam: player.team,
        victimId: victim.id, victimName: victim.name, victimTeam: victim.team, marker: 'autococker',
      });
      tag(player.name);
      await leave(server, first, w);
      const second = await open(cookie);
      const rejoin = await join(second, 'Blitz', { roomId: room.id });
      expect(rejoin.playerId).toBe(w.playerId);
      tag('Blitz');
      room.world.scores[player.team] = 5;
      room.world.matchOver = true;
      await leave(server, second, rejoin);
      const another = await open(cookie);
      const next = await join(another, '[eR33t]Blitz', { createNew: true });
      const nextRoom = server.manager.rooms.get(next.roomId)!;
      nextRoom.world.matchOver = true;
      await leave(server, another, next);
      const guest = await open();
      const fake = await join(guest, 'Someone else', { createNew: true, verified: true, discordId: ownerId });
      server.manager.rooms.get(fake.roomId)!.world.matchOver = true;
      await leave(server, guest, fake);
      const spectator = await open(cookie);
      const watch = await join(spectator, 'Blitz', { createNew: true, spectate: true });
      server.manager.rooms.get(watch.roomId)!.world.matchOver = true;
      await leave(server, spectator, watch);

      const profile = await route(port, endpoint);
      expect(profile.status).toBe(200);
      expect(profile.headers['cache-control']).toContain('no-store');
      expect(profile.headers['access-control-allow-origin']).toBeUndefined();
      expect(profile.data).toMatchObject({
        name: '[eR33t]Blitz', aliases: ['[eR33t]Blitz', 'Blitz'], slug: 'blitz',
        stats: { matches: 2, wins: 1, kills: 2, bestStreak: 1, bestKills: 2 },
      });
      expect(profile.data.recent).toHaveLength(2);
      for (const alias of ['Blitz', 'er33tblitz', '%5BeR33t%5DBlitz']) {
        expect((await route(port, '/api/players/' + alias)).data).toEqual(profile.data);
      }
      for (const bad of ['bl!tz', 'bl%2Fitz', 'BL%ZZ', 'someoneelse', '']) {
        expect((await route(port, '/api/players/' + bad)).status).toBe(404);
      }
      const leaders = server.manager.getArenaLeaderboard().leaders.byKills;
      expect(leaders.filter(p => /blitz/i.test(p.name))).toMatchObject([{ name: '[eR33t]Blitz', matches: 2, kills: 2 }]);
      const saved = server.matchStore.list().find(m => m.roomId === room.id)!;
      expect(saved.players.filter(p => !p.isBot)).toMatchObject([{ name: 'Blitz', kills: 2 }]);
      const wire = JSON.stringify([profile.data, server.manager.listRecentMatches(), leaders]);
      for (const value of [ownerId, ids.account(readSession(cookie))!, cookie.split('=')[1]]) expect(wire).not.toContain(value);
    } finally { await close(); }
  });

  it('requires same-origin JSON, never issues codes over TCP and revokes the session at logout', async () => {
    const { port, server, close, open, join } = await serve();
    try {
      const ids = server.identity!;
      const code = ids.issue(guildId, ownerId);
      const link = '/api/identity/link';
      const profile = '/api/identity';
      const guest = await route(port, profile);
      expect(guest.data).toEqual({ enabled: true, linked: false });
      expect(guest.headers['access-control-allow-origin']).toBeUndefined();
      expect(guest.headers['cache-control']).toContain('no-store');
      expect((await route(port, '/issue', { userId: ownerId, guildId })).status).toBe(404);
      expect((await route(port, profile + '/issue', { userId: ownerId, guildId })).status).toBe(404);
      for (const headers of [{ Host: 'fake.example' }, { Origin: 'https://fake.example' },
        { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
        const denial = await route(port, link, { code }, headers);
        expect(denial.status).toBe(403);
        expect(denial.headers['set-cookie']).toBeUndefined();
      }
      expect((await route(port, link, { code }, { 'Content-Type': 'text/plain' })).status).toBe(415);
      expect((await route(port, link, '{bad')).status).toBe(400);
      expect((await route(port, link, { code: 'A'.repeat(1025) })).status).toBe(413);
      const ok = await route(port, link, { code, name: 'Override' });
      expect(ok.status).toBe(200);
      expect(ok.data).toEqual({ ok: true });
      expect((await route(port, link, { code })).status).toBe(400);
      const Cookie = cookieValue(ok.headers['set-cookie']![0]);
      const info = await route(port, profile, undefined, { Cookie });
      expect(info.data).toEqual({ enabled: true, linked: true, name: '[eR33t]Blitz', aliases: ['[eR33t]Blitz', 'Blitz'] });
      const ws = await open(Cookie);
      await join(ws, 'Blitz');
      const gone = once(ws, 'close');
      const logout = await route(port, profile + '/logout', {}, { Cookie });
      expect(logout.headers['set-cookie']![0]).toContain('Max-Age=0');
      expect((await route(port, profile, undefined, { Cookie })).data).toEqual(guest.data);
      expect((await gone)[0]).toBe(1008);
      await expect(join(await open(Cookie), 'Blitz')).rejects.toThrow(/protected/);
    } finally { await close(); }
  });

  it('rejects cross-origin or missing-origin handshakes bearing a cookie', async () => {
    const { server, port, close } = await serve();
    try {
      const ids = server.identity!;
      const Cookie = cookieValue(ids.redeem(ids.issue(guildId, ownerId), 'Blitz', 'peer'));
      for (const headers of [{ Host: 'play.example.test', Origin: 'https://fake.example', Cookie },
        { Host: 'play.example.test', Cookie }, { Host: 'fake.example', Origin: origin, Cookie }]) {
        const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws', { headers });
        const [error] = await once(ws, 'error');
        expect(error.message).toMatch(/401/);
      }
    } finally { await close(); }
  });

  it.skipIf(process.platform === 'win32')('issues only to AlexAI through the private Unix socket for the configured guild', async () => {
    const ids = new PlayerIdentity(config());
    const socket = path.join(ids.options.dir, 'alexai.sock');
    const ipc = listenForAlex(ids);
    try {
      await once(ipc, 'listening');
      expect(fs.statSync(socket).mode & 0o777).toBe(0o600);
      expect((await route(socket, '/issue', { guildId: otherId, userId: ownerId })).status).toBe(403);
      const reply = await route(socket, '/issue', { guildId, userId: otherId });
      expect(reply.status).toBe(200);
      expect(reply.data.code).toMatch(/^[A-F0-9]{4}(-[A-F0-9]{4}){4}$/);
      expect(() => ids.redeem(reply.data.code, 'Blitz', 'peer')).toThrow(/protected/);
      expect(ids.redeem(reply.data.code, 'Guest', 'peer')).toContain(SESSION_COOKIE);
    } finally {
      await new Promise<void>(done => ipc.close(() => done()));
    }
  });
});

describe('real WebSocket score continuity', () => {
  it('checks direct scrim creation before it can leave any public or private recap row', async () => {
    const { server, open, join, close } = await serve();
    try {
      const ws = await open();
      const opts = { type: 'create_scrim', slug: 'direct-test' };
      await expect(join(ws, 'Blitz', opts)).rejects.toThrow(/protected/);
      expect(server.manager.getScrimRoom('direct-test')).toBeFalsy();
      const w = await join(ws, 'RealGuest', opts);
      expect(w.binaryEnabled).toBe(true);
      const privateRoom = server.manager.getScrimRoom('direct-test')!;
      expect(privateRoom.world.players.get(w.playerId)?.name).toBe('RealGuest');
      const publicRooms = [...server.manager.rooms.values()].filter(r => !r.isScrim);
      expect(publicRooms.flatMap(r => r.analytics.getSummary().players).filter(p => !p.isBot)).toEqual([]);
      await leave(server, ws, w);
      const back = await join(await open(), 'RealGuest', { ...opts, rejoinTicket: w.rejoinTicket });
      expect(back.playerId).toBe(w.playerId);
    } finally { await close(); }
  });

  it('keeps the last played room warm when a solo player refreshes a newly created room', async () => {
    const { server, open, join, close } = await serve();
    try {
      const ws = await open();
      const w = await join(ws, 'Guest', { createNew: true });
      await leave(server, ws, w);
      expect(server.manager.rooms.size).toBe(1);
      const back = await join(await open(), 'Guest', { roomId: w.roomId, rejoinTicket: w.rejoinTicket });
      expect(back.playerId).toBe(w.playerId);
    } finally { await close(); }
  });

  it('reproduces 1/0 plus 13/10 across a guest refresh and retains one recap, counters and best streak', async () => {
    const { server, open, join, close } = await serve();
    try {
      const first = await open();
      const w = await join(first, 'Guest-Red');
      expect(w.rejoinTicket).toMatch(/^[\w-]{43}$/);
      const room = server.manager.rooms.get(w.roomId)!;
      const player = room.world.players.get(w.playerId)!;
      const victim = [...room.world.players.values()].find(p => p.team !== player.team)!;
      const kill = (t: number) => room.analytics.recordKill({ killerId: w.playerId, killerName: player.name,
        killerTeam: player.team, victimName: victim.name, victimId: victim.id, victimTeam: victim.team,
        timestampMs:t*1000, marker:'autococker' });
      player.kills = player.bestStreak = 1;
      player.streak = 1;
      kill(1);
      await leave(server, first, w);
      const second = await open();
      const recovered = await join(second, 'Guest-Red', { roomId:w.roomId, rejoinTicket:w.rejoinTicket });
      expect(recovered.playerId).toBe(w.playerId);
      expect(recovered.rejoinTicket).not.toBe(w.rejoinTicket);
      expect(room.world.players.get(w.playerId)).toMatchObject({ kills:1, bestStreak:1, streak:0, carryingFlagId:null });
      for (let i=0;i<13;i++) {
        kill(i+2);
        if (i<10) room.analytics.recordKill({ victimId:w.playerId, victimName:player.name, victimTeam:player.team,
          killerId:victim.id, killerName:victim.name, killerTeam:victim.team, marker:'autococker', timestampMs:i*1000+2050 });
      }
      const recap = room.analytics.getSummary();
      const humans = recap.players.filter(p=>!p.isBot);
      expect(humans).toHaveLength(1);
      expect(humans[0]).toMatchObject({ kills:14, deaths:10, name:player.name });
      expect(JSON.stringify([recap,room.getSummary(),room.world.buildMetaMessage([])])).not.toContain(recovered.rejoinTicket);
      await leave(server,second,recovered);
      const replay = await join(await open(), 'Guest-Red', { roomId:w.roomId, rejoinTicket:w.rejoinTicket });
      expect(replay.playerId).not.toBe(w.playerId);
    } finally { await close(); }
  });

  it('rejects impersonation, ignores claimed Discord IDs, and safely reconnects even without a tab ticket', async () => {
    const { server, open, join, close } = await serve();
    try {
      const guest = await open();
      await expect(join(guest, '[eR33t]Blitz',{ userId:ownerId, discordId:ownerId, verified:true })).rejects.toThrow(/protected/);
      const ids=server.identity!;
      const cookie=cookieValue(ids.redeem(ids.issue(guildId,ownerId), 'Blitz','loopback'));
      const first = await open(cookie);
      const w = await join(first, '[eR33t]Blitz');
      expect(w.rejoinTicket).toBeUndefined();
      const room = server.manager.rooms.get(w.roomId)!;
      const second = await open(cookie);
      await expect(join(second,'Blitz',{roomId:w.roomId})).rejects.toThrow(/already playing/);
      expect(room.world.players.has(w.playerId)).toBe(true);
      await leave(server, first, w);
      const w2 = await join(second,'Blitz',{roomId:w.roomId});
      expect(w2.playerId).toBe(w.playerId);
      expect(room.world.players.get(w.playerId)?.name).toBe('Blitz');
      expect(room.analytics.getSummary().players.filter(p=>!p.isBot)).toHaveLength(1);
      const wire=JSON.stringify([w2,room.getSummary(),room.world.buildMetaMessage([]),room.analytics.getSummary()]);
      for(const privateValue of [ownerId,cookie.split('=')[1],ids.account(readSession(cookie))!]) {
        expect(wire).not.toContain(privateValue);
      }
    } finally { await close(); }
  });

  it('attributes kills to IDs with two identically named teammates', async () => {
    const { open, join, server, close } = await serve();
    try {
      const a=await join(await open(), 'Duo');
      const b=await join(await open(), 'Opposite', {roomId:a.roomId});
      const c=await join(await open(), 'Duo',{roomId:a.roomId,rejoinTicket:a.rejoinTicket});
      expect(a.playerId).not.toBe(c.playerId);
      const room=server.manager.rooms.get(a.roomId)!;
      const snap=room.world.buildSnapshot([],[]);
      const x=snap.players.find(p=>p.id===a.playerId)!;
      const y=snap.players.find(p=>p.id===b.playerId)!;
      const z=snap.players.find(p=>p.id===c.playerId)!;
      expect(x.team).toEqual(z.team);
      expect(y.team).not.toEqual(x.team);
      snap.kills=[{id:5000,killerId:z.id,killerName:z.name,killerTeam:z.team,
        victimId:y.id,victimName:y.name,victimTeam:y.team,marker:'autococker',timestampMs:1000}];
      room.analytics.ingestSnapshotDelta(snap);
      const list=room.analytics.getSummary().players;
      expect(list.find(p=>p.id===x.id)?.kills).toBe(0);
      expect(list.find(p=>p.id===z.id)?.kills).toBe(1);
      expect(list.find(p=>p.id===y.id)?.deaths).toBe(1);
    } finally { await close(); }
  });

  it('does not restore another player, name, expired tab or match', () => {
    const book=new MatchRejoins();
    const seat=book.join('Guest','1', undefined,undefined,0)!;
    const player={ ...noRecord, kills: 19, team:1 } as SimPlayer;
    book.leave('1',player,1);
    expect(book.join('Guest','2',undefined,'1',2)?.saved).toBeUndefined();
    expect(book.join('NewName','3',undefined,seat.next,3)?.saved).toBeUndefined();
    expect(book.join('Guest','4',undefined,seat.next,GUEST_REJOIN_MS+1)?.saved).toBeUndefined();
    book.join('Team','5','account',undefined,4);
    book.leave('5',player,5);
    book.newMatch();
    expect(book.join('Team','6','account',undefined,6)?.saved).toBeUndefined();
  });
});
