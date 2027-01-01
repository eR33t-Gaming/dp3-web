import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  type IdentityOptions, IdentityError, PlayerIdentity, CLEAR_COOKIE, readSession,
} from './playerIdentity.js';

export function configuredIdentity(env: NodeJS.ProcessEnv): IdentityOptions | undefined {
  const dir = env.DP3_IDENTITY_DIR;
  if (!dir && !env.DP3_DISCORD_OWNER_ID && !env.DP3_DISCORD_GUILD_ID) return;
  if (!dir || !env.DP3_DISCORD_OWNER_ID || !env.DP3_DISCORD_GUILD_ID || !env.DP3_PUBLIC_ORIGIN) {
    throw new Error('Missing DP3 identity configuration');
  }
  return { dir, ownerId: env.DP3_DISCORD_OWNER_ID, guildId: env.DP3_DISCORD_GUILD_ID, origin: env.DP3_PUBLIC_ORIGIN };
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, private',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
  res.end(JSON.stringify(body));
}

function fail(res: http.ServerResponse, err: unknown) {
  if (res.headersSent || res.destroyed) return;
  if (err instanceof IdentityError) send(res, err.status, { error: err.message });
  else send(res, 503, { error: 'Sign-in is unavailable. Try again later.' });
}

async function jsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  if (req.method !== 'POST' || req.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
    throw new IdentityError(415, 'Expected a JSON request.');
  }
  const max = 1024;
  if (Number(req.headers['content-length']) > max) throw new IdentityError(413, 'Request too large.');
  let body = '';
  req.setTimeout(6000, () => req.destroy());
  req.setEncoding('utf8');
  try {
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      body += part;
      if (body.length > max) throw new IdentityError(413, 'Request too large.');
    }
    const v = JSON.parse(body);
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch (err) {
    if (err instanceof IdentityError) throw err;
  }
  throw new IdentityError(400, 'Invalid request.');
}

function clientAddress(req: http.IncomingMessage): string {
  const addr = req.socket.remoteAddress ?? 'unknown';
  // Our only trusted hop is the loopback Apache reverse proxy, which appends the peer.
  const last = req.headers['x-forwarded-for']?.toString().split(',').pop()?.trim();
  return (addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1') && last && net.isIP(last)
    ? last : addr;
}

export function sameSite(req: http.IncomingMessage, identity: PlayerIdentity, requireOrigin: boolean) {
  const site = identity.options.origin;
  return req.headers.host === new URL(site).host &&
    (req.headers.origin === site || (!requireOrigin && req.headers.origin === undefined));
}

export async function identityApi(req: http.IncomingMessage, res: http.ServerResponse, identity?: PlayerIdentity) {
  try {
    if (!identity) {
      if (req.url === '/api/identity' && req.method === 'GET') return send(res, 200, { enabled: false });
      throw new IdentityError(404, 'Sign-in is unavailable.');
    }
    if (!sameSite(req, identity, req.method !== 'GET') ||
        (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site']))) {
      throw new IdentityError(403, 'Open the game directly to sign in.');
    }
    const session = readSession(req.headers.cookie);
    if (req.method === 'GET' && req.url === '/api/identity') {
      return send(res, 200, identity.publicProfile(session));
    }
    if (req.url === '/api/identity/link') {
      const body = await jsonBody(req);
      const cookie = identity.redeem(body.code, body.name, clientAddress(req), session);
      res.setHeader('Set-Cookie', cookie);
      return send(res, 200, { ok: true });
    }
    if (req.url === '/api/identity/logout') {
      await jsonBody(req);
      identity.logout(session);
      res.setHeader('Set-Cookie', CLEAR_COOKIE);
      return send(res, 200, { ok: true });
    }
    throw new IdentityError(404, 'Not found.');
  } catch (err) {
    fail(res, err);
  }
}

// Separate listener, private 0700 directory and 0600 socket. No TCP port, public endpoint,
// Discord bot credential or Discord access token is needed by the game server.
export function listenForAlex(identity: PlayerIdentity): http.Server {
  const socket = path.join(identity.options.dir, 'alexai.sock');
  if (fs.existsSync(socket)) {
    const s = fs.lstatSync(socket);
    if (!s.isSocket() || s.uid !== process.getuid?.()) throw new Error('Unsafe AlexAI socket path');
    // The authoritative game port is already bound before we reclaim our previous socket.
    fs.unlinkSync(socket);
  }
  const ipc = http.createServer({ requestTimeout: 6000, headersTimeout: 5000, maxHeaderSize: 2048 }, async (req, res) => {
    try {
      if (req.url !== '/issue') throw new IdentityError(404, 'Not found.');
      const { guildId, userId } = await jsonBody(req);
      send(res, 200, { code: identity.issue(guildId, userId) });
    } catch (err) {
      fail(res, err);
    }
  });
  ipc.maxConnections = 8;
  ipc.listen(socket, () => fs.chmodSync(socket, 0o600));
  return ipc;
}
