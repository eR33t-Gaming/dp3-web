import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { buildLaunchPlan, type BuildLaunchPlanDeps } from './launchPlan.js';
import { startLauncherHub } from './launcherHub.js';
import { startLocalGameStack, type RunningLocalStack } from './localBridge.js';
import { discoverPballMounts } from './pballDiscovery.js';
import { detectDesktopRuntimes } from './runtimeDetect.js';
import { buildShortcutPlan, executeShortcutPlan } from './shortcut.js';
import type {
  DesktopLaunchConfig,
  DesktopLaunchPlan,
  DesktopRuntimeDiscovery,
  PballDiscoveryResult,
  ShortcutPlan,
} from './types.js';

export interface DoctorReport {
  ok: boolean;
  platform: NodeJS.Platform;
  nodeVersion: string;
  runtimes: DesktopRuntimeDiscovery;
  pball: PballDiscoveryResult;
  notes: string[];
}

export interface RunDesktopResult {
  kind: 'doctor' | 'shortcut' | 'launch';
  doctor?: DoctorReport;
  shortcut?: { created: boolean; stdout: string; plan: ShortcutPlan };
  plan?: DesktopLaunchPlan;
  launched?: boolean;
  lanUrls?: string[];
}

export function buildDoctorReport(
  config: DesktopLaunchConfig,
  repoRoot: string,
  deps: BuildLaunchPlanDeps = {},
): DoctorReport {
  const runtimes = detectDesktopRuntimes({
    preference: config.runtime,
    browserPath: config.browserPath,
    env: deps.env,
    ...deps.runtimeOptions,
  });
  const pball = discoverPballMounts({
    explicitDir: config.pballDir,
    env: deps.env,
    repoRoot,
    ...deps.pballOptions,
  });

  const notes: string[] = [];
  if (runtimes.selected) {
    notes.push(`Primary Chromium shell ready: ${runtimes.selected.name} (${runtimes.selected.executablePath})`);
  } else {
    notes.push('No supported Chromium browser detected (install Microsoft Edge or pass --browser-path).');
  }
  if (runtimes.webView2.installed) {
    notes.push(`Edge WebView2 Evergreen Runtime detected: v${runtimes.webView2.version} (ready for future Tauri v2 packaging).`);
  } else {
    notes.push('Edge WebView2 Evergreen Runtime not detected (not required for Chromium --app shell).');
  }
  if (pball.selected) {
    notes.push(
      `Read-only pball/ mount valid: ${pball.selected.path} (${pball.selected.bspCount} .bsp maps; featured: ${pball.selected.featuredMaps.join(', ') || 'none'}).`,
    );
  } else {
    notes.push('No local pball/ directory found; local mode uses clean-room builtin_speedball.');
  }

  return {
    ok: Boolean(runtimes.selected),
    platform: process.platform,
    nodeVersion: process.version,
    runtimes,
    pball,
    notes,
  };
}

function spawnBrowserWindow(plan: DesktopLaunchPlan): Promise<number | null> {
  // Ensure isolated profile directory exists before launching (never touches pball/)
  fs.mkdirSync(plan.profileDir, { recursive: true });

  return new Promise((resolve, reject) => {
    const child = spawn(plan.runtime.executablePath, plan.browserArgs, {
      stdio: 'ignore',
      shell: false,
      windowsHide: false,
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve(code));
  });
}

function spawnBrowserDetached(plan: DesktopLaunchPlan): void {
  fs.mkdirSync(plan.profileDir, { recursive: true });
  const child = spawn(plan.runtime.executablePath, plan.browserArgs, {
    stdio: 'ignore',
    shell: false,
    detached: true,
    windowsHide: false,
  });
  child.unref();
}

export async function runDesktopCommand(
  config: DesktopLaunchConfig,
  repoRoot: string,
  deps: BuildLaunchPlanDeps = {},
): Promise<RunDesktopResult> {
  if (config.command === 'doctor') {
    return {
      kind: 'doctor',
      doctor: buildDoctorReport(config, repoRoot, deps),
    };
  }

  if (config.command === 'shortcut') {
    const plan = buildShortcutPlan(config, { repoRoot, env: deps.env });
    const result = await executeShortcutPlan(plan);
    return {
      kind: 'shortcut',
      shortcut: result,
    };
  }

  if (config.command === 'launcher') {
    if (config.dryRun) {
      const plan = buildLaunchPlan(config, { repoRoot, ...deps });
      return { kind: 'launch', plan, launched: false };
    }

    const localStackRef: { current: RunningLocalStack | null } = { current: null };
    const hub = await startLauncherHub({
      repoRoot,
      listenPort: 0,
      baseConfig: config,
      deps,
      onLaunchPlan: async (launchPlan) => {
        if (launchPlan.profile === 'local' && launchPlan.localServer) {
          if (localStackRef.current) {
            await localStackRef.current.stop();
            localStackRef.current = null;
          }
          localStackRef.current = await startLocalGameStack(repoRoot, launchPlan.localServer);
        }
        spawnBrowserDetached(launchPlan);
      },
    });

    const plan = buildLaunchPlan(config, {
      repoRoot,
      ...deps,
      launcherHubUrl: hub.url,
    });

    const stopActiveStack = async (): Promise<void> => {
      const active = localStackRef.current;
      localStackRef.current = null;
      if (active) await active.stop();
    };

    const onSignal = () => {
      void (async () => {
        await stopActiveStack();
        await hub.close();
        process.exit(0);
      })();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    try {
      await spawnBrowserWindow(plan);
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      await stopActiveStack();
      await hub.close();
    }

    return { kind: 'launch', plan, launched: true };
  }

  const plan = buildLaunchPlan(config, { repoRoot, ...deps });
  if (config.dryRun) {
    return { kind: 'launch', plan, launched: false };
  }

  if (plan.profile === 'local' && plan.localServer) {
    const stack = await startLocalGameStack(repoRoot, plan.localServer);
    const cleanup = () => {
      void stack.stop().finally(() => process.exit(0));
    };
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);

    try {
      await spawnBrowserWindow(plan);
    } finally {
      process.off('SIGINT', cleanup);
      process.off('SIGTERM', cleanup);
      await stack.stop();
    }
    return {
      kind: 'launch',
      plan,
      launched: true,
      lanUrls: stack.lanUrls,
    };
  }

  await spawnBrowserWindow(plan);
  return { kind: 'launch', plan, launched: true };
}
