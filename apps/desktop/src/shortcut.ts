import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DesktopValidationError,
  sanitizeShortcutName,
  sanitizeWindowsPath,
} from './sanitize.js';
import type { DesktopLaunchConfig, ShortcutPlan } from './types.js';

const execFileAsync = promisify(execFile);

export interface BuildShortcutPlanOptions {
  repoRoot: string;
  env?: Record<string, string | undefined>;
}

function buildShortcutForwardArgs(config: DesktopLaunchConfig): string[] {
  const profile = config.shortcut?.profile ?? 'live';
  const args: string[] = [profile];

  if (config.query.map) args.push('--map', config.query.map);
  if (config.query.mode) args.push('--mode', config.query.mode);
  if (config.query.netgraph) args.push('--netgraph');
  if (config.query.playtest) args.push('--playtest');
  if (config.query.blitzOpen) args.push('--blitz-open', config.query.blitzOpen);
  if (config.query.remasters) {
    for (const r of config.query.remasters) {
      args.push('--remaster', `${r.key}=${r.value}`);
    }
  }
  if (config.window.fullscreen) args.push('--fullscreen');
  if (config.window.maximized) args.push('--maximized');
  if (!config.window.unlockFps) args.push('--vsync');
  if (config.window.rawDpi) args.push('--raw-dpi');
  if (config.window.gpuBackend !== 'auto') args.push('--gpu-backend', config.window.gpuBackend);
  if (config.runtime !== 'auto') args.push('--runtime', config.runtime);
  if (profile === 'local' && config.local.lan) args.push('--lan');

  return args;
}

export function buildShortcutPlan(
  config: DesktopLaunchConfig,
  options: BuildShortcutPlanOptions,
): ShortcutPlan {
  const env = options.env ?? process.env;
  const repoRoot = sanitizeWindowsPath(path.resolve(options.repoRoot), 'Repository root');
  const name = sanitizeShortcutName(config.shortcut?.name ?? 'DP3 Repainted');
  const profile = config.shortcut?.profile ?? 'live';

  const defaultDesktopDir = path.join(env.USERPROFILE?.trim() || os.homedir(), 'Desktop');
  const targetDir = config.shortcut?.targetDir
    ? sanitizeWindowsPath(config.shortcut.targetDir, 'Shortcut target directory')
    : sanitizeWindowsPath(defaultDesktopDir, 'Desktop directory');

  const shortcutPath = path.join(targetDir, `${name}.lnk`);
  const targetPath = path.join(repoRoot, 'apps', 'desktop', 'bin', 'dp3-desktop.cmd');
  const powershellScriptPath = path.join(
    repoRoot,
    'apps',
    'desktop',
    'scripts',
    'create-shortcut.ps1',
  );

  const forwardArgs = buildShortcutForwardArgs(config);
  const argumentString = forwardArgs.join(' ');
  const description =
    profile === 'local'
      ? 'DP3: Repainted — Local LAN / Offline Practice Desktop Client'
      : profile === 'launcher'
        ? 'DP3: Repainted — Standalone Desktop Launcher Hub'
        : 'DP3: Repainted — Standalone Desktop Client (play.er33t.com)';

  const powershellArgs = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    powershellScriptPath,
    '-ShortcutPath',
    shortcutPath,
    '-TargetPath',
    targetPath,
    '-WorkingDirectory',
    repoRoot,
    '-Arguments',
    argumentString,
    '-Description',
    description,
    ...(config.dryRun ? ['-DryRun'] : []),
  ];

  return {
    name,
    shortcutPath,
    targetPath,
    workingDirectory: repoRoot,
    arguments: forwardArgs,
    argumentString,
    description,
    dryRun: config.dryRun,
    powershellScriptPath,
    powershellArgs,
  };
}

function resolvePowerShellExe(): string {
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'pwsh';
}

export async function executeShortcutPlan(
  plan: ShortcutPlan,
): Promise<{ created: boolean; stdout: string; plan: ShortcutPlan }> {
  if (plan.dryRun) {
    return {
      created: false,
      stdout: JSON.stringify(plan, null, 2),
      plan,
    };
  }
  if (process.platform !== 'win32') {
    throw new DesktopValidationError('Windows .lnk shortcut creation is only supported on Windows.');
  }
  const psExe = resolvePowerShellExe();
  const { stdout } = await execFileAsync(psExe, plan.powershellArgs, {
    windowsHide: true,
    timeout: 15_000,
  });
  return {
    created: true,
    stdout: stdout.trim(),
    plan,
  };
}
