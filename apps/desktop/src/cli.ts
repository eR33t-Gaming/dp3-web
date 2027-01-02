import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { formatDesktopHelpText, parseDesktopCliArgs } from './config.js';
import { runDesktopCommand, type RunDesktopResult } from './runner.js';
import { DesktopValidationError } from './sanitize.js';

function resolveRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Works from both `apps/desktop/src/cli.ts` and `apps/desktop/dist/cli.js`
  return path.resolve(here, '..', '..', '..');
}

function formatHumanSummary(result: RunDesktopResult): string {
  if (result.kind === 'doctor' && result.doctor) {
    const d = result.doctor;
    const lines = [
      `DP3: Repainted Desktop Doctor (${d.platform}, Node ${d.nodeVersion})`,
      `Status: ${d.ok ? 'READY' : 'ACTION NEEDED'}`,
      `Browser Runtime: ${d.runtimes.selected ? `${d.runtimes.selected.name} -> ${d.runtimes.selected.executablePath}` : 'NOT FOUND'}`,
      `WebView2 Runtime: ${d.runtimes.webView2.installed ? `v${d.runtimes.webView2.version} (${d.runtimes.webView2.executablePath})` : 'NOT DETECTED'}`,
      `pball/ Mount (read-only): ${d.pball.selected ? `${d.pball.selected.path} (${d.pball.selected.bspCount} .bsp maps)` : 'None (clean-room builtin_speedball fallback)'}`,
      '',
      'Probed pball/ candidates:',
      ...d.pball.candidates.map(
        (c) => `  - [${c.valid ? 'VALID' : 'SKIP '}] (${c.source}) ${c.path}${c.valid ? ` -> ${c.bspCount} maps` : c.reason ? ` (${c.reason})` : ''}`,
      ),
    ];
    return lines.join('\n');
  }

  if (result.kind === 'shortcut' && result.shortcut) {
    const p = result.shortcut.plan;
    return [
      `DP3: Repainted Desktop Shortcut ${p.dryRun ? '(DRY RUN — zero files written)' : '(CREATED)'}`,
      `Shortcut: ${p.shortcutPath}`,
      `Target:   ${p.targetPath}`,
      `Args:     ${p.argumentString}`,
    ].join('\n');
  }

  if (result.kind === 'launch' && result.plan) {
    const p = result.plan;
    const lines = [
      `DP3: Repainted Desktop Launch ${p.dryRun ? '(DRY RUN)' : '(COMPLETE)'}`,
      `Profile:  ${p.profile}`,
      `URL:      ${p.targetUrl}`,
      `Runtime:  ${p.runtime.name} (${p.runtime.executablePath})`,
      `ProfileDir: ${p.profileDir}`,
      `pball/:   ${p.pball.selected ? `${p.pball.selected.path} (${p.pball.selected.bspCount} maps, read-only)` : 'builtin_speedball fallback'}`,
    ];
    if (p.localServer) {
      lines.push(
        `LocalServer: http://${p.localServer.serverHost}:${p.localServer.serverPort} (client ${p.localServer.clientUrl}, lan=${p.localServer.lan})`,
      );
    }
    if (result.lanUrls && result.lanUrls.length > 0) {
      lines.push(`LAN URLs: ${result.lanUrls.join(', ')}`);
    }
    lines.push('Browser Flags:', ...p.browserArgs.map((a) => `  ${a}`));
    return lines.join('\n');
  }

  return '';
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  try {
    const config = parseDesktopCliArgs(argv);
    if (config.command === 'help') {
      console.log(formatDesktopHelpText());
      return 0;
    }

    const repoRoot = resolveRepoRoot();
    const result = await runDesktopCommand(config, repoRoot);

    if (config.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatHumanSummary(result));
    }
    return result.kind === 'doctor' && result.doctor && !result.doctor.ok ? 1 : 0;
  } catch (err) {
    if (err instanceof DesktopValidationError) {
      console.error(`[DP3 Desktop] Validation error: ${err.message}`);
      return 2;
    }
    console.error(
      `[DP3 Desktop] Error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

const resolvedArgv1 = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isCliMain =
  Boolean(resolvedArgv1) &&
  (resolvedArgv1.endsWith(path.join('apps', 'desktop', 'src', 'cli.ts')) ||
    resolvedArgv1.endsWith(path.join('apps', 'desktop', 'dist', 'cli.js')));

if (isCliMain) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
