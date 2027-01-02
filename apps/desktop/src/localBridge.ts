import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { LocalServerPlan } from './types.js';

const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TRAVERSAL_RE = /(?:^|\/|\\)\.\.(?:\/|\\|$)|%2e%2e|%252e|%5c/i;

export interface LocalClientProxyOptions {
  clientDistDir: string;
  serverHost: string;
  serverPort: number;
  listenHost?: string;
  listenPort?: number;
}

export interface RunningLocalClientProxy {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

/**
 * Safely resolves a URL pathname under `rootDir`, preventing directory traversal,
 * null bytes, encoded escape sequences, and escaping `rootDir`.
 */
export function resolveSafeStaticFile(rootDir: string, rawUrlPath: string): string | null {
  if (!rawUrlPath || CONTROL_CHAR_RE.test(rawUrlPath) || TRAVERSAL_RE.test(rawUrlPath)) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawUrlPath);
  } catch {
    return null;
  }
  if (CONTROL_CHAR_RE.test(decoded) || decoded.includes('\\') || TRAVERSAL_RE.test(decoded)) {
    return null;
  }
  const relPath = decoded.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, relPath || 'index.html');
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : resolvedRoot + path.sep;
  if (candidate !== resolvedRoot && !candidate.startsWith(rootPrefix)) {
    return null;
  }
  return candidate;
}

function shouldProxyToGameServer(pathname: string): boolean {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/assets/pball/')
  );
}

/**
 * Zero-dependency local HTTP + WebSocket companion server that serves compiled
 * `apps/client/dist` static files while reverse-proxying `/api/*`, `/assets/pball/*`,
 * and `/ws` upgrades to the local 64 Hz `@dp3/server`.
 */
export async function createLocalClientProxy(
  options: LocalClientProxyOptions,
): Promise<RunningLocalClientProxy> {
  const resolvedDist = path.resolve(options.clientDistDir);
  const listenHost = options.listenHost ?? '127.0.0.1';
  const listenPort = options.listenPort ?? 0;

  const activeSockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    const rawUrl = req.url ?? '/';
    const rawPathPart = rawUrl.split('?', 1)[0] ?? '/';
    if (CONTROL_CHAR_RE.test(rawPathPart) || TRAVERSAL_RE.test(rawPathPart)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (shouldProxyToGameServer(pathname)) {
      const proxyReq = http.request(
        {
          hostname: options.serverHost,
          port: options.serverPort,
          path: rawUrl,
          method: req.method ?? 'GET',
          headers: {
            ...req.headers,
            host: `${options.serverHost}:${options.serverPort}`,
          },
        },
        (proxyRes) => {
          res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          proxyRes.pipe(res);
        },
      );
      proxyReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'Local DP3 game server unavailable' }));
        }
      });
      req.pipe(proxyReq);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    const filePath = resolveSafeStaticFile(resolvedDist, pathname);
    if (!filePath) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    let targetFile = filePath;
    try {
      const st = fs.statSync(targetFile);
      if (st.isDirectory()) {
        targetFile = path.join(targetFile, 'index.html');
      }
    } catch {
      // SPA deep-link fallback (e.g. /scrim/<slug>) when no file extension requested
      if (!path.extname(pathname)) {
        targetFile = path.join(resolvedDist, 'index.html');
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }
    }

    try {
      const data = fs.readFileSync(targetFile);
      const ext = path.extname(targetFile).toLowerCase();
      res.writeHead(200, {
        'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
      });
      if (req.method === 'HEAD') {
        res.end();
      } else {
        res.end(data);
      }
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });

  // Tunnel WebSocket `/ws` upgrades transparently to the local 64 Hz server
  server.on('upgrade', (req, clientSocket, head) => {
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?', 1)[0] ?? '/';
    if (pathname !== '/ws' && !pathname.startsWith('/ws/')) {
      clientSocket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      clientSocket.destroy();
      return;
    }

    const upstream = net.connect(options.serverPort, options.serverHost, () => {
      const headerLines: string[] = [
        `${req.method ?? 'GET'} ${rawUrl} HTTP/${req.httpVersion}`,
      ];
      for (let idx = 0; idx < req.rawHeaders.length; idx += 2) {
        const key = req.rawHeaders[idx];
        const val = req.rawHeaders[idx + 1];
        if (key.toLowerCase() === 'host') {
          headerLines.push(`Host: ${options.serverHost}:${options.serverPort}`);
        } else {
          headerLines.push(`${key}: ${val}`);
        }
      }
      upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    activeSockets.add(upstream);
    if (clientSocket instanceof net.Socket) activeSockets.add(clientSocket);

    const teardown = () => {
      activeSockets.delete(upstream);
      if (clientSocket instanceof net.Socket) activeSockets.delete(clientSocket);
      if (!upstream.destroyed) upstream.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };
    upstream.on('error', teardown);
    upstream.on('close', teardown);
    clientSocket.on('error', teardown);
    clientSocket.on('close', teardown);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, listenHost, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
  const displayHost = listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost;

  return {
    server,
    host: listenHost,
    port: actualPort,
    url: `http://${displayHost}:${actualPort}`,
    close(): Promise<void> {
      for (const sock of [...activeSockets]) {
        try {
          sock.destroy();
        } catch {
          // Ignore teardown socket errors
        }
      }
      activeSockets.clear();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

export function listLanIpv4Addresses(): string[] {
  const interfaces = os.networkInterfaces();
  const out: string[] = [];
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        out.push(info.address);
      }
    }
  }
  return out;
}

export async function waitForHttpHealth(
  healthUrl: string,
  timeoutMs = 15_000,
  pollIntervalMs = 200,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
    } catch {
      // Server still warming up
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return false;
}

export interface RunningLocalStack {
  clientUrl: string;
  lanUrls: string[];
  serverHealthUrl: string;
  usingViteFallback: boolean;
  stop(): Promise<void>;
}

function killChildSafely(child: ChildProcess | null): void {
  if (!child || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore already-exited processes
  }
}

/**
 * Starts the local authoritative 64 Hz `@dp3/server` with strictly read-only `DP3_PBALL_DIR`,
 * plus either the zero-dependency built-in proxy for `apps/client/dist` or a Vite dev fallback.
 */
export async function startLocalGameStack(
  repoRoot: string,
  plan: LocalServerPlan,
): Promise<RunningLocalStack> {
  const distServerEntry = path.join(repoRoot, 'apps', 'server', 'dist', 'index.js');
  const srcServerEntry = path.join(repoRoot, 'apps', 'server', 'src', 'index.ts');
  const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');

  const serverEntry = fs.existsSync(distServerEntry) ? distServerEntry : srcServerEntry;
  const serverArgs = [tsxCli, serverEntry];

  const serverChild = spawn(process.execPath, serverArgs, {
    cwd: repoRoot,
    env: {
      ...process.env,
      ...plan.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });

  const healthy = await waitForHttpHealth(plan.healthUrl, 15_000);
  if (!healthy) {
    killChildSafely(serverChild);
    throw new Error(`Local @dp3/server failed to become healthy at ${plan.healthUrl} within 15s.`);
  }

  const clientDistDir = path.join(repoRoot, 'apps', 'client', 'dist');
  const hasClientDist = fs.existsSync(path.join(clientDistDir, 'index.html'));

  let proxy: RunningLocalClientProxy | null = null;
  let viteChild: ChildProcess | null = null;
  let actualClientPort = plan.clientPort;

  if (hasClientDist) {
    proxy = await createLocalClientProxy({
      clientDistDir,
      serverHost: plan.serverHost,
      serverPort: plan.serverPort,
      listenHost: plan.clientHost,
      listenPort: plan.clientPort,
    });
    actualClientPort = proxy.port;
  } else {
    const viteBin = path.join(repoRoot, 'node_modules', 'vite', 'bin', 'vite.js');
    viteChild = spawn(
      process.execPath,
      [viteBin, '--host', plan.clientHost, '--port', String(plan.clientPort), '--strictPort'],
      {
        cwd: path.join(repoRoot, 'apps', 'client'),
        env: {
          ...process.env,
          DP3_SERVER_URL: `http://${plan.serverHost}:${plan.serverPort}`,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      },
    );
    const viteReady = await waitForHttpHealth(`http://127.0.0.1:${plan.clientPort}/`, 15_000);
    if (!viteReady) {
      killChildSafely(viteChild);
      killChildSafely(serverChild);
      throw new Error(`Local Vite dev server failed to start on port ${plan.clientPort}.`);
    }
  }

  const lanUrls = plan.lan
    ? listLanIpv4Addresses().map((ip) => `http://${ip}:${actualClientPort}`)
    : [];

  let stopped = false;
  return {
    clientUrl: `http://127.0.0.1:${actualClientPort}`,
    lanUrls,
    serverHealthUrl: plan.healthUrl,
    usingViteFallback: !hasClientDist,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      if (proxy) await proxy.close();
      killChildSafely(viteChild);
      killChildSafely(serverChild);
    },
  };
}
