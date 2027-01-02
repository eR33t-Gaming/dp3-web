import crypto from 'node:crypto';
import http from 'node:http';
import { buildLaunchPlan, type BuildLaunchPlanDeps } from './launchPlan.js';
import { createDefaultConfig } from './config.js';
import { listLanIpv4Addresses } from './localBridge.js';
import { discoverPballMounts } from './pballDiscovery.js';
import { detectDesktopRuntimes } from './runtimeDetect.js';
import {
  DesktopValidationError,
  sanitizeBlitzOpenMode,
  sanitizeGameMode,
  sanitizeMapName,
} from './sanitize.js';
import {
  GAME_MODES,
  LIVE_ORIGIN,
  type DesktopLaunchConfig,
  type DesktopLaunchPlan,
} from './types.js';

export interface LauncherHubOptions {
  repoRoot: string;
  listenPort?: number;
  baseConfig?: DesktopLaunchConfig;
  deps?: BuildLaunchPlanDeps;
  onLaunchPlan?: (plan: DesktopLaunchPlan, config: DesktopLaunchConfig) => Promise<void> | void;
}

export interface RunningLauncherHub {
  server: http.Server;
  url: string;
  port: number;
  sessionToken: string;
  close(): Promise<void>;
}

interface HubLaunchRequestBody {
  profile?: 'live' | 'scrim' | 'local';
  scrimInput?: string;
  map?: string;
  mode?: string;
  netgraph?: boolean;
  playtest?: boolean;
  blitzOpen?: string;
  fullscreen?: boolean;
  unlockFps?: boolean;
  rawDpi?: boolean;
  lan?: boolean;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  return /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(hostHeader.trim());
}

function isLoopbackOriginHeader(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return (
      u.protocol === 'http:' &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 16_384): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new DesktopValidationError('Request payload too large.');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new DesktopValidationError('Malformed JSON payload.');
  }
}

function renderHubHtml(nonce: string, sessionToken: string): string {
  const modeOptions = GAME_MODES.map(
    (m) => `<option value="${m}">${m.toUpperCase()}</option>`,
  ).join('');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>DP3: Repainted — Desktop Launcher</title>
<style>
  :root { color-scheme: dark; --bg: #080d16; --panel: #10192b; --border: #253655; --accent: #38bdf8; --good: #4ade80; --warn: #fbbf24; --text: #edf4ff; --muted: #94a3b8; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: "Segoe UI", system-ui, -apple-system, sans-serif; background: radial-gradient(circle at top, #13213a 0%, var(--bg) 62%); color: var(--text); padding: 20px; }
  .wrap { max-width: 960px; margin: 0 auto; display: grid; gap: 16px; }
  header { display: flex; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid var(--border); padding-bottom: 12px; }
  h1 { margin: 0; font-size: 22px; letter-spacing: 0.04em; text-transform: uppercase; }
  .badge { font-size: 12px; padding: 4px 10px; border-radius: 999px; border: 1px solid var(--border); background: rgba(56,189,248,0.12); color: var(--accent); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px; display: grid; gap: 10px; }
  .card h2 { margin: 0; font-size: 15px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--accent); }
  label { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
  input, select { background: #09101d; color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; font-size: 13px; }
  .checks { display: flex; flex-wrap: wrap; gap: 12px; font-size: 12px; color: var(--text); }
  .checks label { display: flex; align-items: center; gap: 6px; color: var(--text); }
  button { background: linear-gradient(135deg, #0284c7, #2563eb); color: #fff; border: 0; border-radius: 8px; padding: 10px 14px; font-weight: 700; cursor: pointer; font-size: 13px; }
  button:hover { filter: brightness(1.1); }
  .meta { font-size: 12px; color: var(--muted); line-height: 1.5; }
  .status-line { font-family: Consolas, monospace; font-size: 12px; padding: 10px 12px; border-radius: 8px; background: #060b14; border: 1px solid var(--border); color: var(--good); min-height: 38px; white-space: pre-wrap; }
  .err { color: #f87171; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>DP3: Repainted · Desktop Client</h1>
      <div class="meta">Standalone Windows WebGPU Shell · Isolated 30-day Discord Session · Strictly Read-Only pball/</div>
    </div>
    <span class="badge" id="runtime-badge">Probing runtime...</span>
  </header>

  <div class="grid">
    <section class="card">
      <h2>1. Play Live (play.er33t.com)</h2>
      <label>Map (optional)
        <input id="live-map" placeholder="pbcup, blitz, airtime, propaint2..." maxlength="32" />
      </label>
      <label>Mode
        <select id="live-mode"><option value="">Room Default</option>${modeOptions}</select>
      </label>
      <label>Blitz Open Lighting
        <select id="live-blitz"><option value="">Default</option><option value="day">Day</option><option value="dusk">Dusk</option><option value="night">Night</option><option value="stock">Stock</option></select>
      </label>
      <div class="checks">
        <label><input type="checkbox" id="opt-netgraph" /> Netgraph</label>
        <label><input type="checkbox" id="opt-playtest" /> Playtest HUD</label>
        <label><input type="checkbox" id="opt-fps" checked /> Unlock FPS (120–360Hz)</label>
        <label><input type="checkbox" id="opt-fs" /> Fullscreen</label>
        <label><input type="checkbox" id="opt-rawdpi" /> 1:1 Raw DPI</label>
      </div>
      <button id="btn-live">Launch play.er33t.com</button>
    </section>

    <section class="card">
      <h2>2. Join Private Scrim</h2>
      <div class="meta">Paste a <code>play.er33t.com/?scrim=...</code> invite URL, local LAN URL, or bare scrim code.</div>
      <label>Invite URL or Scrim Code
        <input id="scrim-input" placeholder="https://play.er33t.com/?scrim=er33t-scrim" maxlength="256" />
      </label>
      <button id="btn-scrim">Join Scrim Window</button>
    </section>

    <section class="card">
      <h2>3. Local LAN / Offline Practice</h2>
      <div class="meta" id="pball-summary">Probing local pball/ mounts (strictly read-only)...</div>
      <div class="checks">
        <label><input type="checkbox" id="opt-lan" /> Allow LAN Teammates (0.0.0.0)</label>
      </div>
      <button id="btn-local">Launch Local 64Hz Server + Client</button>
    </section>
  </div>

  <section class="card">
    <h2>Input &amp; Pointer-Lock Ergonomics</h2>
    <div class="meta">
      Standalone app mode removes browser tabs, sidebars, and Ctrl+W accidents while isolating your 30-day Discord <code>__Host-dp3</code> cookie from daily browsing.
      Press <strong>M</strong> in-match to open the Lobby cleanly without fighting pointer lock, or <strong>Esc</strong> once to release cursor lock. Use <strong>Fullscreen</strong> or <strong>F11</strong> on multi-monitor rigs.
    </div>
    <div class="status-line" id="status-line">Ready.</div>
  </section>
</div>
<script nonce="${escapeHtml(nonce)}">
const TOKEN = ${JSON.stringify(sessionToken)};
const statusEl = document.getElementById('status-line');
function setStatus(msg, isErr) {
  statusEl.textContent = msg;
  statusEl.className = isErr ? 'status-line err' : 'status-line';
}
async function refreshStatus() {
  try {
    const res = await fetch('/api/launcher/status');
    const data = await res.json();
    document.getElementById('runtime-badge').textContent = data.runtime ? data.runtime.name : 'No Chromium Runtime';
    const pb = data.pball && data.pball.selected;
    document.getElementById('pball-summary').textContent = pb
      ? 'Read-only mount: ' + pb.path + ' (' + pb.bspCount + ' .bsp maps)'
      : 'No local pball/ detected — runs clean-room builtin_speedball.';
  } catch (e) {
    setStatus('Failed to load launcher diagnostics: ' + e.message, true);
  }
}
async function triggerLaunch(payload) {
  setStatus('Validating & building launch plan...', false);
  try {
    const res = await fetch('/api/launcher/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-DP3-Launcher-Token': TOKEN },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    setStatus('Launched ' + data.profile.toUpperCase() + ': ' + data.targetUrl, false);
  } catch (e) {
    setStatus('Blocked: ' + e.message, true);
  }
}
function commonOpts() {
  return {
    netgraph: document.getElementById('opt-netgraph').checked,
    playtest: document.getElementById('opt-playtest').checked,
    unlockFps: document.getElementById('opt-fps').checked,
    fullscreen: document.getElementById('opt-fs').checked,
    rawDpi: document.getElementById('opt-rawdpi').checked,
  };
}
document.getElementById('btn-live').addEventListener('click', () => triggerLaunch({
  profile: 'live',
  map: document.getElementById('live-map').value.trim() || undefined,
  mode: document.getElementById('live-mode').value || undefined,
  blitzOpen: document.getElementById('live-blitz').value || undefined,
  ...commonOpts(),
}));
document.getElementById('btn-scrim').addEventListener('click', () => triggerLaunch({
  profile: 'scrim',
  scrimInput: document.getElementById('scrim-input').value.trim(),
  ...commonOpts(),
}));
document.getElementById('btn-local').addEventListener('click', () => triggerLaunch({
  profile: 'local',
  map: document.getElementById('live-map').value.trim() || undefined,
  mode: document.getElementById('live-mode').value || undefined,
  lan: document.getElementById('opt-lan').checked,
  ...commonOpts(),
}));
refreshStatus();
</script>
</body>
</html>`;
}

/**
 * Starts the loopback-only interactive Desktop Launcher Hub on `127.0.0.1`.
 * Enforces strict Host/Origin checks, CSP with per-response script nonce, and a random
 * per-session CSRF token on all state-changing/launch POST endpoints.
 */
export async function startLauncherHub(options: LauncherHubOptions): Promise<RunningLauncherHub> {
  const sessionToken = crypto.randomBytes(24).toString('hex');
  const listenPort = options.listenPort ?? 0;

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Loopback Host required' }));
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/') {
      const nonce = crypto.randomBytes(16).toString('base64');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': `default-src 'self'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'`,
      });
      res.end(renderHubHtml(nonce, sessionToken));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/launcher/status') {
      const pball = discoverPballMounts({
        explicitDir: options.baseConfig?.pballDir,
        repoRoot: options.repoRoot,
        env: options.deps?.env,
        ...options.deps?.pballOptions,
      });
      const runtimes = detectDesktopRuntimes({
        preference: options.baseConfig?.runtime ?? 'auto',
        browserPath: options.baseConfig?.browserPath,
        env: options.deps?.env,
        ...options.deps?.runtimeOptions,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          ok: true,
          liveOrigin: LIVE_ORIGIN,
          runtime: runtimes.selected,
          availableRuntimes: runtimes.available,
          webView2: runtimes.webView2,
          pball,
          lanIps: listLanIpv4Addresses(),
        }),
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/launcher/launch') {
      const providedToken = req.headers['x-dp3-launcher-token'];
      if (
        typeof providedToken !== 'string' ||
        providedToken !== sessionToken ||
        !isLoopbackOriginHeader(req.headers.origin)
      ) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden: invalid launcher session token or origin' }));
        return;
      }

      try {
        const body = (await readJsonBody(req)) as HubLaunchRequestBody;
        const profile = body.profile ?? 'live';
        if (profile !== 'live' && profile !== 'scrim' && profile !== 'local') {
          throw new DesktopValidationError(`Unsupported launcher profile "${String(profile)}".`);
        }

        const base = options.baseConfig ?? createDefaultConfig(profile);
        const cfg: DesktopLaunchConfig = {
          ...base,
          command: profile,
          scrimInput: typeof body.scrimInput === 'string' ? body.scrimInput : undefined,
          query: {
            ...(body.map ? { map: sanitizeMapName(body.map) } : {}),
            ...(body.mode ? { mode: sanitizeGameMode(body.mode) } : {}),
            ...(body.netgraph ? { netgraph: true } : {}),
            ...(body.playtest ? { playtest: true } : {}),
            ...(body.blitzOpen ? { blitzOpen: sanitizeBlitzOpenMode(body.blitzOpen) } : {}),
          },
          window: {
            ...base.window,
            fullscreen: Boolean(body.fullscreen),
            unlockFps: body.unlockFps !== undefined ? Boolean(body.unlockFps) : base.window.unlockFps,
            rawDpi: Boolean(body.rawDpi),
          },
          local: {
            ...base.local,
            lan: Boolean(body.lan),
          },
        };

        const plan = buildLaunchPlan(cfg, {
          repoRoot: options.repoRoot,
          ...options.deps,
        });

        if (options.onLaunchPlan) {
          await options.onLaunchPlan(plan, cfg);
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            ok: true,
            profile: plan.profile,
            targetUrl: plan.targetUrl,
            runtime: plan.runtime.name,
            pballMounted: Boolean(plan.pball.selected),
            dryRun: plan.dryRun,
          }),
        );
      } catch (err) {
        const status = err instanceof DesktopValidationError ? 400 : 500;
        const message = err instanceof Error ? err.message : 'Launcher request failed';
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;

  return {
    server,
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}/`,
    sessionToken,
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
