import {
  DEFAULT_LOCAL_CLIENT_PORT,
  DEFAULT_LOCAL_SERVER_PORT,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
} from './launchPlan.js';
import {
  DesktopValidationError,
  sanitizeAllowedOrigin,
  sanitizeBlitzOpenMode,
  sanitizeBrowserExecutablePath,
  sanitizeGameMode,
  sanitizeMapName,
  sanitizePort,
  sanitizeRemasterOverride,
  sanitizeRoomId,
  sanitizeShortcutName,
  sanitizeWindowsPath,
} from './sanitize.js';
import {
  GPU_BACKENDS,
  RUNTIME_PREFERENCES,
  type CliCommand,
  type DesktopLaunchConfig,
  type GpuBackend,
  type RuntimePreference,
} from './types.js';

const GPU_BACKEND_SET = new Set<string>(GPU_BACKENDS);
const RUNTIME_PREF_SET = new Set<string>(RUNTIME_PREFERENCES);
const BOT_SKILLS = new Set(['easy', 'normal', 'pro', 'adaptive']);
const COMMANDS = new Set<string>(['live', 'scrim', 'local', 'launcher', 'doctor', 'shortcut', 'help']);

export function createDefaultConfig(command: CliCommand = 'live'): DesktopLaunchConfig {
  return {
    command,
    runtime: 'auto',
    query: {},
    window: {
      fullscreen: false,
      maximized: false,
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      unlockFps: true,
      webgpu: true,
      gpuBackend: 'auto',
      rawDpi: false,
    },
    local: {
      host: '127.0.0.1',
      serverPort: DEFAULT_LOCAL_SERVER_PORT,
      clientPort: DEFAULT_LOCAL_CLIENT_PORT,
      lan: false,
    },
    dryRun: false,
    json: false,
  };
}

function readNextValue(argv: readonly string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined) {
    throw new DesktopValidationError(`Flag ${flag} requires a value.`);
  }
  return next;
}

export function parseDesktopCliArgs(argv: readonly string[]): DesktopLaunchConfig {
  const config = createDefaultConfig('live');
  let i = 0;

  if (argv.length > 0 && !argv[0].startsWith('-')) {
    const candidateCmd = argv[0].trim().toLowerCase();
    if (!COMMANDS.has(candidateCmd)) {
      throw new DesktopValidationError(
        `Unknown command "${argv[0]}". Expected one of: live, scrim, local, launcher, doctor, shortcut, help.`,
      );
    }
    config.command = candidateCmd as CliCommand;
    i = 1;

    // Optional positional scrim target right after `scrim`
    if (config.command === 'scrim' && i < argv.length && !argv[i].startsWith('-')) {
      config.scrimInput = argv[i];
      i++;
    }
  }

  let shortcutName = 'DP3 Repainted';
  let shortcutTargetDir: string | undefined;
  let shortcutProfile: 'live' | 'local' | 'launcher' = 'live';

  while (i < argv.length) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      config.command = 'help';
      return config;
    }

    // Support both `--flag value` and `--flag=value`
    let flag = raw;
    let inlineVal: string | undefined;
    const eqIdx = raw.indexOf('=');
    if (raw.startsWith('--') && eqIdx > 2) {
      flag = raw.slice(0, eqIdx);
      inlineVal = raw.slice(eqIdx + 1);
    }

    const takeVal = (): string => {
      if (inlineVal !== undefined) return inlineVal;
      const val = readNextValue(argv, i, flag);
      i++;
      return val;
    };

    switch (flag) {
      case '--map':
        config.query.map = sanitizeMapName(takeVal());
        break;
      case '--mode':
        config.query.mode = sanitizeGameMode(takeVal());
        break;
      case '--room':
        config.query.room = sanitizeRoomId(takeVal());
        break;
      case '--scrim': {
        config.scrimInput = takeVal();
        if (config.command === 'live') config.command = 'scrim';
        break;
      }
      case '--origin':
        config.origin = sanitizeAllowedOrigin(takeVal());
        break;
      case '--netgraph':
        config.query.netgraph = true;
        break;
      case '--playtest':
        config.query.playtest = true;
        break;
      case '--spectate':
        config.query.spectate = true;
        break;
      case '--practice':
        config.query.practice = true;
        break;
      case '--armory':
        config.query.armory = true;
        break;
      case '--blitz-open':
        config.query.blitzOpen = sanitizeBlitzOpenMode(takeVal());
        break;
      case '--remaster': {
        const override = sanitizeRemasterOverride(takeVal());
        config.query.remasters = [...(config.query.remasters ?? []), override];
        break;
      }
      case '--pball-dir':
        config.pballDir = sanitizeWindowsPath(takeVal(), 'pball directory');
        break;
      case '--profile-dir':
        config.window.profileDir = sanitizeWindowsPath(takeVal(), 'Profile directory');
        break;
      case '--runtime': {
        const pref = takeVal().trim().toLowerCase();
        if (!RUNTIME_PREF_SET.has(pref)) {
          throw new DesktopValidationError(
            `Invalid runtime "${pref}". Expected one of: ${RUNTIME_PREFERENCES.join(', ')}.`,
          );
        }
        config.runtime = pref as RuntimePreference;
        break;
      }
      case '--browser-path':
        config.browserPath = sanitizeBrowserExecutablePath(takeVal());
        break;
      case '--fullscreen':
        config.window.fullscreen = true;
        config.window.maximized = false;
        break;
      case '--maximized':
        config.window.maximized = true;
        config.window.fullscreen = false;
        break;
      case '--width': {
        const w = Number(takeVal());
        if (!Number.isInteger(w) || w < 800 || w > 7680) {
          throw new DesktopValidationError('--width must be an integer between 800 and 7680.');
        }
        config.window.width = w;
        break;
      }
      case '--height': {
        const h = Number(takeVal());
        if (!Number.isInteger(h) || h < 600 || h > 4320) {
          throw new DesktopValidationError('--height must be an integer between 600 and 4320.');
        }
        config.window.height = h;
        break;
      }
      case '--fps-unlock':
        config.window.unlockFps = true;
        break;
      case '--no-fps-unlock':
      case '--vsync':
        config.window.unlockFps = false;
        break;
      case '--no-webgpu':
        config.window.webgpu = false;
        break;
      case '--gpu-backend': {
        const backend = takeVal().trim().toLowerCase();
        if (!GPU_BACKEND_SET.has(backend)) {
          throw new DesktopValidationError(
            `Invalid GPU backend "${backend}". Expected one of: ${GPU_BACKENDS.join(', ')}.`,
          );
        }
        config.window.gpuBackend = backend as GpuBackend;
        break;
      }
      case '--raw-dpi':
        config.window.rawDpi = true;
        break;
      case '--local':
        config.command = 'local';
        break;
      case '--launcher':
        config.command = 'launcher';
        break;
      case '--lan':
        config.local.lan = true;
        break;
      case '--server-port':
        config.local.serverPort = sanitizePort(Number(takeVal()), 'Local server port');
        break;
      case '--client-port':
        config.local.clientPort = sanitizePort(Number(takeVal()), 'Local client port');
        break;
      case '--bot-skill': {
        const skill = takeVal().trim().toLowerCase();
        if (!BOT_SKILLS.has(skill)) {
          throw new DesktopValidationError(
            `Invalid bot skill "${skill}". Expected easy, normal, pro, or adaptive.`,
          );
        }
        config.local.botSkill = skill as 'easy' | 'normal' | 'pro' | 'adaptive';
        break;
      }
      case '--name':
        shortcutName = sanitizeShortcutName(takeVal());
        break;
      case '--target-dir':
        shortcutTargetDir = sanitizeWindowsPath(takeVal(), 'Shortcut target directory');
        break;
      case '--shortcut-profile': {
        const prof = takeVal().trim().toLowerCase();
        if (prof !== 'live' && prof !== 'local' && prof !== 'launcher') {
          throw new DesktopValidationError('--shortcut-profile must be live, local, or launcher.');
        }
        shortcutProfile = prof;
        break;
      }
      case '--dry-run':
        config.dryRun = true;
        break;
      case '--json':
        config.json = true;
        break;
      default:
        throw new DesktopValidationError(`Unknown CLI flag "${raw}". Run with --help for usage.`);
    }

    i++;
  }

  if (config.command === 'shortcut') {
    config.shortcut = {
      name: shortcutName,
      ...(shortcutTargetDir ? { targetDir: shortcutTargetDir } : {}),
      profile: shortcutProfile,
    };
  }

  return config;
}

export function formatDesktopHelpText(): string {
  return [
    'DP3: Repainted — Standalone Windows Desktop Client',
    '',
    'Usage:',
    '  npm run desktop -- [command] [options]',
    '  apps\\desktop\\bin\\dp3-desktop.cmd [command] [options]',
    '',
    'Commands:',
    '  live                    Launch https://play.er33t.com in a standalone window (default)',
    '  scrim <url-or-code>     Join a private scrim by invite URL or slug',
    '  local                   Start local 64Hz @dp3/server (read-only pball/) + desktop window',
    '  launcher                Open the interactive DP3 Desktop Launcher Hub (loopback UI)',
    '  doctor                  Probe Edge/Chrome/WebView2 runtimes and read-only pball/ mounts',
    '  shortcut                Create a Windows Desktop .lnk shortcut (supports --dry-run)',
    '',
    'Game & Query Options:',
    '  --map <name>            Preselect map (e.g. pbcup, blitz, airtime, propaint2)',
    '  --mode <mode>           ctf | elim | duel | instagib | koth | tdm | siege | pong',
    '  --room <id>             Target public room ID',
    '  --scrim <url-or-code>   Private scrim invite URL or code',
    '  --netgraph              Enable netgraph HUD (?netgraph=1)',
    '  --playtest              Enable playtest telemetry HUD (?playtest=1)',
    '  --blitz-open <preset>   day | dusk | night | stock',
    '  --remaster <k=v>        Optional remaster override (e.g. airtime=dusk, remaster=stock)',
    '  --spectate / --practice / --armory',
    '',
    'Window, GPU & Profile Options:',
    '  --fullscreen            Launch directly in fullscreen (--start-fullscreen)',
    '  --maximized             Launch maximized window',
    '  --width <px>            Window width (default 1600)',
    '  --height <px>           Window height (default 900)',
    '  --fps-unlock / --vsync  Unlock frame rate for 120-360Hz (default on; --vsync disables)',
    '  --gpu-backend <mode>    auto | d3d11 | d3d11on12 | vulkan | gl',
    '  --raw-dpi               Pass --force-device-scale-factor=1 for 1:1 raw pixel scaling',
    '  --runtime <kind>        auto | edge | chrome | brave',
    '  --browser-path <exe>    Explicit Chromium browser executable path',
    '  --profile-dir <dir>     Isolated profile dir (preserves 30-day Discord __Host-dp3 cookie)',
    '',
    'Local Server & Diagnostics Options:',
    '  --pball-dir <dir>       Explicit read-only retail pball/ directory',
    '  --lan                   Bind local proxy on 0.0.0.0 for LAN teammates',
    '  --server-port <port>    Local @dp3/server port (default 27950)',
    '  --client-port <port>    Local client/launcher port (default 27955)',
    '  --bot-skill <level>     easy | normal | pro | adaptive',
    '  --dry-run               Print resolved launch or shortcut plan without spawning anything',
    '  --json                  Emit structured JSON output',
    '',
    'Shortcut Options (with `shortcut` command):',
    '  --name <label>          Shortcut name (default "DP3 Repainted")',
    '  --target-dir <dir>      Destination folder (default Windows Desktop)',
    '  --shortcut-profile <p>  live | local | launcher (default live)',
  ].join('\n');
}
