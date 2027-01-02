import fs from 'node:fs';
import path from 'node:path';
import { DesktopValidationError, sanitizeBrowserExecutablePath } from './sanitize.js';
import type {
  BrowserRuntimeInfo,
  BrowserRuntimeKind,
  DesktopRuntimeDiscovery,
  RuntimePreference,
  WebView2RuntimeInfo,
} from './types.js';

export interface RuntimeFsProbe {
  existsSync(targetPath: string): boolean;
  isFileSync(targetPath: string): boolean;
  readdirSync(targetPath: string): string[];
}

const DEFAULT_RUNTIME_FS: RuntimeFsProbe = {
  existsSync: (p) => fs.existsSync(p),
  isFileSync: (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
  readdirSync: (p) => {
    try {
      return fs.readdirSync(p);
    } catch {
      return [];
    }
  },
};

export interface RuntimeDetectOptions {
  preference?: RuntimePreference;
  browserPath?: string;
  env?: Record<string, string | undefined>;
  fsProbe?: RuntimeFsProbe;
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number(n));
  const pb = b.split('.').map((n) => Number(n));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return db - da;
  }
  return 0;
}

function buildBrowserCandidatePaths(
  env: Record<string, string | undefined>,
): Array<{ kind: Exclude<BrowserRuntimeKind, 'custom'>; name: string; paths: string[] }> {
  const pfX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const localAppData = env.LOCALAPPDATA || '';

  const withLocal = (rel: string, sysPaths: string[]): string[] =>
    localAppData ? [...sysPaths, path.join(localAppData, rel)] : sysPaths;

  return [
    {
      kind: 'edge',
      name: 'Microsoft Edge (Chromium / WebGPU)',
      paths: withLocal(path.join('Microsoft', 'Edge', 'Application', 'msedge.exe'), [
        path.join(pfX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      ]),
    },
    {
      kind: 'chrome',
      name: 'Google Chrome (Chromium / WebGPU)',
      paths: withLocal(path.join('Google', 'Chrome', 'Application', 'chrome.exe'), [
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pfX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ]),
    },
    {
      kind: 'brave',
      name: 'Brave Browser (Chromium / WebGPU)',
      paths: withLocal(path.join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'), [
        path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
        path.join(pfX86, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      ]),
    },
  ];
}

export function detectWebView2Runtime(
  env: Record<string, string | undefined> = process.env,
  fsProbe: RuntimeFsProbe = DEFAULT_RUNTIME_FS,
): WebView2RuntimeInfo {
  const pfX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const roots = [
    path.join(pfX86, 'Microsoft', 'EdgeWebView', 'Application'),
    path.join(pf, 'Microsoft', 'EdgeWebView', 'Application'),
  ];

  const found: Array<{ version: string; exe: string; rootDir: string }> = [];

  for (const rootDir of roots) {
    if (!fsProbe.existsSync(rootDir)) continue;
    const entries = fsProbe.readdirSync(rootDir);
    for (const entry of entries) {
      if (!/^\d+(?:\.\d+){1,3}$/.test(entry)) continue;
      const exe = path.join(rootDir, entry, 'msedgewebview2.exe');
      if (fsProbe.isFileSync(exe)) {
        found.push({ version: entry, exe, rootDir });
      }
    }
  }

  if (found.length === 0) {
    return {
      installed: false,
      version: null,
      executablePath: null,
      rootDir: null,
    };
  }

  found.sort((a, b) => compareSemverDesc(a.version, b.version));
  const best = found[0];
  return {
    installed: true,
    version: best.version,
    executablePath: best.exe,
    rootDir: best.rootDir,
  };
}

export function detectDesktopRuntimes(options: RuntimeDetectOptions = {}): DesktopRuntimeDiscovery {
  const env = options.env ?? process.env;
  const fsProbe = options.fsProbe ?? DEFAULT_RUNTIME_FS;
  const preference = options.preference ?? 'auto';
  const webView2 = detectWebView2Runtime(env, fsProbe);

  const available: BrowserRuntimeInfo[] = [];
  for (const group of buildBrowserCandidatePaths(env)) {
    for (const exePath of group.paths) {
      if (fsProbe.isFileSync(exePath)) {
        available.push({
          kind: group.kind,
          name: group.name,
          executablePath: exePath,
          source: 'detected',
        });
        break;
      }
    }
  }

  if (options.browserPath?.trim()) {
    const cleanPath = sanitizeBrowserExecutablePath(options.browserPath);
    if (!fsProbe.isFileSync(cleanPath)) {
      throw new DesktopValidationError(`Configured browser executable does not exist: "${cleanPath}".`);
    }
    const lower = path.basename(cleanPath).toLowerCase();
    const kind: BrowserRuntimeKind = lower.includes('msedge')
      ? 'edge'
      : lower.includes('chrome')
        ? 'chrome'
        : lower.includes('brave')
          ? 'brave'
          : 'custom';
    return {
      selected: {
        kind,
        name: `Custom Chromium Runtime (${path.basename(cleanPath)})`,
        executablePath: cleanPath,
        source: 'override',
      },
      available,
      webView2,
    };
  }

  let selected: BrowserRuntimeInfo | null = null;
  if (preference === 'auto') {
    selected = available[0] ?? null;
  } else {
    selected = available.find((rt) => rt.kind === preference) ?? null;
  }

  return {
    selected,
    available,
    webView2,
  };
}
