import os from 'node:os';
import path from 'node:path';
import { discoverPballMounts, type PballDiscoveryOptions } from './pballDiscovery.js';
import { detectDesktopRuntimes, type RuntimeDetectOptions } from './runtimeDetect.js';
import {
  DesktopValidationError,
  assertSafeBrowserArg,
  buildTargetUrl,
  parseScrimInput,
  sanitizeAllowedOrigin,
  sanitizePort,
  sanitizeWindowsPath,
} from './sanitize.js';
import {
  LIVE_ORIGIN,
  type BrowserRuntimeInfo,
  type DesktopLaunchConfig,
  type DesktopLaunchPlan,
  type LaunchProfileKind,
  type LaunchQueryOptions,
  type LocalServerPlan,
  type WindowAndGpuOptions,
} from './types.js';

export const DEFAULT_WINDOW_WIDTH = 1600;
export const DEFAULT_WINDOW_HEIGHT = 900;
export const DEFAULT_LOCAL_SERVER_PORT = 27950;
export const DEFAULT_LOCAL_CLIENT_PORT = 27955;

export function resolveDefaultProfileDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const baseDir =
    env.LOCALAPPDATA?.trim() ||
    path.join(env.USERPROFILE?.trim() || os.homedir(), 'AppData', 'Local');
  return sanitizeWindowsPath(path.join(baseDir, 'DP3-Repainted', 'profile'), 'Profile directory');
}

export function buildBrowserFlags(
  targetUrl: string,
  profileDir: string,
  runtime: BrowserRuntimeInfo,
  windowOpts: WindowAndGpuOptions,
): string[] {
  const safeProfileDir = sanitizeWindowsPath(profileDir, 'Profile directory');
  const args: string[] = [
    `--app=${targetUrl}`,
    `--user-data-dir=${safeProfileDir}`,
    '--class=DP3-Repainted',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--autoplay-policy=no-user-gesture-required',
  ];

  if (runtime.kind === 'edge') {
    args.push('--disable-features=msEdgeSidebarV2,EdgeCollections,Translate');
  } else {
    args.push('--disable-features=Translate');
  }

  if (windowOpts.webgpu) {
    args.push('--enable-unsafe-webgpu');
  }

  if (windowOpts.gpuBackend !== 'auto') {
    args.push(`--use-angle=${windowOpts.gpuBackend}`);
  }

  if (windowOpts.unlockFps) {
    args.push('--disable-frame-rate-limit', '--disable-gpu-vsync');
  }

  if (windowOpts.rawDpi) {
    args.push('--force-device-scale-factor=1');
  }

  if (windowOpts.fullscreen) {
    args.push('--start-fullscreen');
  } else if (windowOpts.maximized) {
    args.push('--start-maximized');
  } else {
    const w = Math.max(800, Math.min(7680, Math.round(windowOpts.width || DEFAULT_WINDOW_WIDTH)));
    const h = Math.max(600, Math.min(4320, Math.round(windowOpts.height || DEFAULT_WINDOW_HEIGHT)));
    args.push(`--window-size=${w},${h}`);
  }

  return args.map(assertSafeBrowserArg);
}

export interface BuildLaunchPlanDeps {
  env?: Record<string, string | undefined>;
  repoRoot?: string;
  pballOptions?: Omit<PballDiscoveryOptions, 'explicitDir' | 'env' | 'repoRoot'>;
  runtimeOptions?: Omit<RuntimeDetectOptions, 'preference' | 'browserPath' | 'env'>;
  launcherHubUrl?: string;
}

export function buildLaunchPlan(
  config: DesktopLaunchConfig,
  deps: BuildLaunchPlanDeps = {},
): DesktopLaunchPlan {
  const env = deps.env ?? process.env;
  const pball = discoverPballMounts({
    explicitDir: config.pballDir,
    env,
    repoRoot: deps.repoRoot,
    ...deps.pballOptions,
  });

  const runtimes = detectDesktopRuntimes({
    preference: config.runtime,
    browserPath: config.browserPath,
    env,
    ...deps.runtimeOptions,
  });

  if (!runtimes.selected) {
    throw new DesktopValidationError(
      config.runtime === 'auto'
        ? 'No supported Chromium desktop runtime found (Microsoft Edge, Google Chrome, or Brave). Install Microsoft Edge or pass --browser-path <exe>.'
        : `Requested runtime "${config.runtime}" was not found on this machine. Pass --runtime auto or --browser-path <exe>.`,
    );
  }

  const profileDir = config.window.profileDir
    ? sanitizeWindowsPath(config.window.profileDir, 'Profile directory')
    : resolveDefaultProfileDir(env);

  let profile: LaunchProfileKind;
  let origin: string;
  let targetUrl: string;
  let localServer: LocalServerPlan | null = null;
  const notes: string[] = [];

  if (config.command === 'scrim') {
    if (!config.scrimInput) {
      throw new DesktopValidationError(
        'Scrim mode requires a scrim invite URL or code (e.g. --scrim er33t-vs-dop or --scrim https://play.er33t.com/?scrim=er33t-vs-dop).',
      );
    }
    profile = 'scrim';
    const parsed = parseScrimInput(config.scrimInput, config.origin ?? LIVE_ORIGIN);
    origin = parsed.origin;
    const mergedQuery: LaunchQueryOptions = {
      ...(parsed.scrimSlug ? { scrim: parsed.scrimSlug } : {}),
      ...(parsed.roomId ? { room: parsed.roomId } : {}),
      ...(parsed.map ? { map: parsed.map } : {}),
      ...(parsed.mode ? { mode: parsed.mode } : {}),
      ...(parsed.spectate ? { spectate: true } : {}),
      ...(parsed.netgraph ? { netgraph: true } : {}),
      ...(parsed.playtest ? { playtest: true } : {}),
      ...(parsed.blitzOpen ? { blitzOpen: parsed.blitzOpen } : {}),
      ...config.query,
    };
    targetUrl = buildTargetUrl(origin, mergedQuery);
  } else if (config.command === 'local') {
    profile = 'local';
    const serverPort = sanitizePort(config.local.serverPort, 'Local server port');
    const clientPort = sanitizePort(config.local.clientPort, 'Local client port');
    if (serverPort === clientPort) {
      throw new DesktopValidationError(
        `Local server port (${serverPort}) and client port (${clientPort}) must be different.`,
      );
    }
    const clientBindHost = config.local.lan ? '0.0.0.0' : '127.0.0.1';
    origin = `http://127.0.0.1:${clientPort}`;
    targetUrl = buildTargetUrl(origin, config.query);

    const serverEnv: Record<string, string> = {
      DP3_HOST: '127.0.0.1',
      DP3_PORT: String(serverPort),
    };
    if (pball.selected) {
      serverEnv.DP3_PBALL_DIR = pball.selected.path;
    }
    if (config.local.botSkill) {
      serverEnv.DP3_BOT_SKILL = config.local.botSkill;
    }

    localServer = {
      enabled: true,
      readOnlyPballDir: pball.selected?.path ?? null,
      serverHost: '127.0.0.1',
      serverPort,
      clientHost: clientBindHost,
      clientPort,
      lan: config.local.lan,
      env: serverEnv,
      clientUrl: origin,
      healthUrl: `http://127.0.0.1:${serverPort}/api/health`,
    };
  } else if (config.command === 'launcher') {
    profile = 'launcher';
    const hubUrl = deps.launcherHubUrl ?? `http://127.0.0.1:${sanitizePort(config.local.clientPort, 'Launcher port')}/`;
    const parsedHub = new URL(hubUrl);
    origin = sanitizeAllowedOrigin(parsedHub.origin);
    targetUrl = parsedHub.toString();
  } else {
    profile = 'live';
    origin = sanitizeAllowedOrigin(config.origin ?? LIVE_ORIGIN);
    targetUrl = buildTargetUrl(origin, config.query);
  }

  const browserArgs = buildBrowserFlags(targetUrl, profileDir, runtimes.selected, config.window);

  notes.push(
    'Isolated profile dir preserves the 30-day Discord link cookie (__Host-dp3) and DP3 binds separately from your normal browser.',
  );
  if (config.window.unlockFps) {
    notes.push(
      'High-refresh FPS unlock flags active (--disable-frame-rate-limit --disable-gpu-vsync); pass --vsync for locked laptop VSync.',
    );
  }
  notes.push(
    'Pointer lock ergonomics: press M in-match to toggle the Lobby cleanly; Esc releases pointer lock once (press F11 or launch with --fullscreen on multi-monitor setups).',
  );
  if (pball.selected) {
    notes.push(
      `Mounted local pball/ read-only: ${pball.selected.path} (${pball.selected.bspCount} .bsp maps).`,
    );
  } else {
    notes.push(
      'No local retail pball/ directory detected; local mode falls back cleanly to standalone builtin_speedball.',
    );
  }

  return {
    profile,
    targetUrl,
    origin,
    runtime: runtimes.selected,
    webView2: runtimes.webView2,
    profileDir,
    browserArgs,
    pball,
    localServer,
    dryRun: config.dryRun,
    notes,
  };
}
