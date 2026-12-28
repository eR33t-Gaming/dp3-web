#!/usr/bin/env node
/**
 * Local Production-Bundle Deploy Readiness Smoke Verifier (`scripts/verify-deploy-readiness.mjs`)
 *
 * Verifies that DP3-Web's production build artifacts are complete and healthy:
 *   1. Checks compiled `apps/server/dist/index.js`, `apps/client/dist/index.html`,
 *      and `apps/client/dist/.cache/char/manifest.json` (+ baked WebP atlas files).
 *   2. Spawns the built server (`apps/server/dist/index.js`) in an isolated child process
 *      on an ephemeral free loopback port (`DP3_HOST=127.0.0.1`, `DP3_PORT=<ephemeral>`,
 *      read-only `DP3_PBALL_DIR`).
 *   3. Verifies HTTP endpoints:
 *      - `GET /api/health`
 *      - `GET /api/rooms` (warm `0H/8B`)
 *      - `GET /api/maps`
 *      - `GET /assets/pball/maps/pbcup.bsp` (when `DP3_PBALL_DIR` is mounted)
 *      - Traversal rejection: raw `GET /assets/pball/../package.json` & `%2e%2e` -> `404`
 *   4. Connects a real WebSocket client (`/ws`), joins in binary mode (`binary: true`),
 *      verifies `welcome` + live 64Hz binary snapshot (`OP_BINARY_SNAPSHOT = 0x01`) +
 *      `1H/7B` bot swap-out + `0H/8B` backfill on disconnect + clean shutdown!
 *
 * Usage:
 *   node scripts/verify-deploy-readiness.mjs
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const DEFAULT_PBALL_CANDIDATES = [
  process.env.DP3_PBALL_DIR,
  path.resolve(REPO_ROOT, '../DP3/DP3-RTX-main/Q2RTX/pball'),
  path.resolve(REPO_ROOT, '../DP3/digitalpaintball/paintball2/pball'),
  path.resolve(REPO_ROOT, '../pball'),
  '/data/pball',
].filter(Boolean);

function assert(cond, msg) {
  if (!cond) throw new Error(`Deploy readiness assertion failed: ${msg}`);
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function rawHttpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: 'GET', path: rawPath },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function waitForHealth(baseUrl, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/api/health`);
      if (resp.ok) return await resp.json();
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Built server did not become healthy within ${timeoutMs}ms (${lastErr})`);
}

function checkBuildArtifacts() {
  const serverEntry = path.join(REPO_ROOT, 'apps', 'server', 'dist', 'index.js');
  const clientIndex = path.join(REPO_ROOT, 'apps', 'client', 'dist', 'index.html');
  const charManifestPath = path.join(REPO_ROOT, 'apps', 'client', 'dist', '.cache', 'char', 'manifest.json');

  assert(fs.existsSync(serverEntry) && fs.statSync(serverEntry).size > 0, `Missing ${serverEntry}`);
  assert(fs.existsSync(clientIndex) && fs.statSync(clientIndex).size > 0, `Missing ${clientIndex}`);
  assert(fs.existsSync(charManifestPath) && fs.statSync(charManifestPath).size > 0, `Missing ${charManifestPath}`);

  const manifest = JSON.parse(fs.readFileSync(charManifestPath, 'utf8'));
  assert(manifest.version === 1, 'Invalid char atlas manifest version');
  assert(manifest.atlas?.files?.albedo, 'Char atlas manifest missing atlas.files.albedo');
  for (const rel of [manifest.atlas.files.albedo, manifest.atlas.files.maskRough, manifest.atlas.files.normal]) {
    const full = path.join(path.dirname(charManifestPath), rel);
    assert(fs.existsSync(full) && fs.statSync(full).size > 0, `Missing baked char atlas file ${full}`);
  }

  return {
    serverEntryBytes: fs.statSync(serverEntry).size,
    clientIndexBytes: fs.statSync(clientIndex).size,
    charManifestVersion: manifest.version,
    charBakedTotalKb: Number(((manifest.stats?.bakedTotalBytes ?? 0) / 1024).toFixed(1)),
  };
}

function spawnBuiltServer(port, pballDir) {
  const bootCode = `
    import { createDp3Server } from './apps/server/dist/index.js';
    const host = process.env.DP3_HOST || '127.0.0.1';
    const port = Number(process.env.DP3_PORT || 27950);
    const srv = createDp3Server({ pballDir: process.env.DP3_PBALL_DIR || undefined });
    srv.httpServer.listen(port, host, () => {
      console.log('[smoke-server] listening on http://' + host + ':' + port);
    });
    const shutdown = () => {
      srv.close().then(() => process.exit(0)).catch(() => process.exit(1));
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  `;

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    DP3_HOST: '127.0.0.1',
    DP3_PORT: String(port),
  };
  if (pballDir) env.DP3_PBALL_DIR = pballDir;

  const child = spawn(process.execPath, ['--import', 'tsx', '-e', bootCode], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += String(d);
  });

  return {
    child,
    getStderr: () => stderr,
    async stop() {
      if (child.exitCode !== null) return;
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore
          }
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(killTimer);
          resolve();
        });
        child.kill('SIGTERM');
      });
    },
  };
}

async function runWebSocketSmoke(port, baseUrl) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  let welcomeMsg = null;
  let binarySnapBytes = 0;

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket smoke timed out')), 6000);
      const checkDone = () => {
        if (welcomeMsg && binarySnapBytes > 0) {
          clearTimeout(timer);
          resolve();
        }
      };
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      ws.once('open', () => {
        ws.send(JSON.stringify({ type: 'join', name: 'DeployProbe', binary: true }));
      });
      ws.on('message', (raw, isBinary) => {
        if (isBinary) {
          const buf = raw instanceof Buffer ? raw : Buffer.from(raw);
          // OP_BINARY_SNAPSHOT === 0x01
          if (buf.length > 4 && buf[0] === 0x01 && binarySnapBytes === 0) {
            binarySnapBytes = buf.length;
            checkDone();
          }
        } else {
          const msg = JSON.parse(String(raw));
          if (msg.type === 'welcome') {
            welcomeMsg = msg;
            checkDone();
          }
        }
      });
    });

    assert(welcomeMsg.binaryEnabled === true, 'WS welcome did not confirm binaryEnabled=true');
    assert(welcomeMsg.tickRate === 64, `Expected tickRate=64, got ${welcomeMsg.tickRate}`);

    const roomsWhileJoined = await (await fetch(`${baseUrl}/api/rooms`)).json();
    const joinedRoom = roomsWhileJoined.rooms.find((r) => r.id === welcomeMsg.roomId);
    assert(joinedRoom, `Joined room ${welcomeMsg.roomId} missing from /api/rooms`);
    assert(
      joinedRoom.humanCount === 1 && joinedRoom.botCount === 7,
      `Expected 1H/7B swap-out while joined, got ${joinedRoom.humanCount}H/${joinedRoom.botCount}B`,
    );

    ws.close();
    await new Promise((r) => setTimeout(r, 120));

    const roomsAfterLeave = await (await fetch(`${baseUrl}/api/rooms`)).json();
    const roomAfter = roomsAfterLeave.rooms.find((r) => r.id === welcomeMsg.roomId);
    assert(
      roomAfter && roomAfter.humanCount === 0 && roomAfter.botCount === 8,
      `Expected 0H/8B backfill after disconnect, got ${roomAfter?.humanCount}H/${roomAfter?.botCount}B`,
    );

    return {
      roomId: welcomeMsg.roomId,
      mapName: welcomeMsg.mapName,
      binarySnapBytes,
      joinedOccupancy: '1H/7B',
      backfillOccupancy: '0H/8B',
    };
  } finally {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  }
}

async function main() {
  const t0 = Date.now();
  const artifacts = checkBuildArtifacts();

  const pballDir =
    DEFAULT_PBALL_CANDIDATES.find((dir) => fs.existsSync(path.join(dir, 'maps', 'pbcup.bsp'))) ?? null;
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawnBuiltServer(port, pballDir);

  try {
    const health = await waitForHealth(baseUrl);
    assert(health.ok === true && health.service === 'dp3-web', 'Invalid /api/health payload');
    assert(health.tickRate === 64 && health.binaryProtocol === true, 'Expected 64Hz binary server');

    const rooms = await (await fetch(`${baseUrl}/api/rooms`)).json();
    assert(rooms.ok === true && Array.isArray(rooms.rooms) && rooms.rooms.length >= 1, 'Invalid /api/rooms');
    assert(
      rooms.rooms[0].humanCount === 0 && rooms.rooms[0].botCount === 8,
      `Expected warm 0H/8B initial room, got ${rooms.rooms[0].humanCount}H/${rooms.rooms[0].botCount}B`,
    );

    const maps = await (await fetch(`${baseUrl}/api/maps`)).json();
    assert(Array.isArray(maps.maps) && maps.maps.length >= 1, 'Invalid /api/maps');

    let pbcupBytes = 0;
    if (pballDir) {
      assert(health.pballMounted === true, 'Expected pballMounted=true when DP3_PBALL_DIR is present');
      const bspRes = await fetch(`${baseUrl}/assets/pball/maps/pbcup.bsp`);
      assert(bspRes.status === 200, `Expected 200 for pbcup.bsp, got ${bspRes.status}`);
      const bspBuf = Buffer.from(await bspRes.arrayBuffer());
      pbcupBytes = bspBuf.byteLength;
      assert(pbcupBytes > 100_000 && bspBuf.subarray(0, 4).toString('ascii') === 'IBSP', 'Invalid pbcup.bsp magic/size');
    }

    // Security check: BOTH raw `..` and URL-encoded `%2e%2e` path traversal MUST return 404
    const travRaw = await rawHttpGet(port, '/assets/pball/../package.json');
    assert(travRaw.status === 404, `Expected 404 on raw traversal, got ${travRaw.status}`);
    const travEnc = await rawHttpGet(port, '/assets/pball/%2e%2e/package.json');
    assert(travEnc.status === 404, `Expected 404 on encoded traversal, got ${travEnc.status}`);

    const wsSmoke = await runWebSocketSmoke(port, baseUrl);
    const elapsedMs = Date.now() - t0;

    console.log(
      JSON.stringify(
        {
          ok: true,
          elapsedMs,
          port,
          pballMounted: health.pballMounted,
          mapCount: health.mapCount,
          artifacts,
          http: {
            health: 200,
            rooms: 200,
            maps: 200,
            pbcupBspBytes: pbcupBytes,
            traversalRawStatus: travRaw.status,
            traversalEncodedStatus: travEnc.status,
          },
          ws: wsSmoke,
        },
        null,
        2,
      ),
    );
  } catch (err) {
    const stderr = proc.getStderr().trim();
    if (stderr) console.error('[smoke-server stderr]\n' + stderr);
    throw err;
  } finally {
    await proc.stop();
  }
}

main().catch((err) => {
  console.error('[verify-deploy-readiness] FAILED:', err);
  process.exit(1);
});
