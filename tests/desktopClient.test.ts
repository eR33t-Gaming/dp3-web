import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DesktopValidationError,
  LIVE_ORIGIN,
  buildBrowserFlags,
  buildLaunchPlan,
  buildShortcutPlan,
  buildTargetUrl,
  createDefaultConfig,
  createLocalClientProxy,
  detectDesktopRuntimes,
  detectWebView2Runtime,
  discoverPballMounts,
  parseDesktopCliArgs,
  parseScrimInput,
  resolveSafeStaticFile,
  runDesktopCommand,
  sanitizeAllowedOrigin,
  sanitizeBrowserExecutablePath,
  sanitizeShortcutName,
  sanitizeWindowsPath,
  startLauncherHub,
  startLocalGameStack,
  type DesktopLaunchPlan,
  type ReadOnlyFsProbe,
  type RuntimeFsProbe,
} from '../apps/desktop/src/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

function createMockRuntimeFs(existingFiles: string[], dirEntries: Record<string, string[]> = {}): RuntimeFsProbe {
  const fileSet = new Set(existingFiles.map((p) => path.normalize(p).toLowerCase()));
  const dirMap = new Map<string, string[]>();
  for (const [dir, entries] of Object.entries(dirEntries)) {
    dirMap.set(path.normalize(dir).toLowerCase(), entries);
  }
  return {
    existsSync: (p) => {
      const k = path.normalize(p).toLowerCase();
      return fileSet.has(k) || dirMap.has(k);
    },
    isFileSync: (p) => fileSet.has(path.normalize(p).toLowerCase()),
    readdirSync: (p) => dirMap.get(path.normalize(p).toLowerCase()) ?? [],
  };
}

function createMockPballFs(dirs: Record<string, string[]>, files: string[]): ReadOnlyFsProbe {
  const dirMap = new Map<string, string[]>();
  for (const [d, entries] of Object.entries(dirs)) {
    dirMap.set(path.normalize(d).toLowerCase(), entries);
  }
  const fileSet = new Set(files.map((f) => path.normalize(f).toLowerCase()));

  return {
    statSync: (p) => {
      const k = path.normalize(p).toLowerCase();
      if (dirMap.has(k)) return { isDirectory: () => true, isFile: () => false };
      if (fileSet.has(k)) return { isDirectory: () => false, isFile: () => true };
      throw new Error(`ENOENT: ${p}`);
    },
    readdirSync: (p) => {
      const k = path.normalize(p).toLowerCase();
      const entries = dirMap.get(k);
      if (!entries) throw new Error(`ENOENT: ${p}`);
      return entries;
    },
    accessReadSync: (p) => {
      const k = path.normalize(p).toLowerCase();
      if (!dirMap.has(k) && !fileSet.has(k)) throw new Error(`EACCES: ${p}`);
    },
  };
}

describe('DP3 Standalone Desktop Client — CLI & Config Parsing', () => {
  it('parses live, scrim, local, launcher, doctor, shortcut, and help commands accurately', () => {
    const live = parseDesktopCliArgs([
      'live',
      '--map', 'blitz',
      '--mode=ctf',
      '--netgraph',
      '--playtest',
      '--blitz-open', 'dusk',
      '--remaster', 'airtime=night',
      '--fullscreen',
      '--gpu-backend', 'd3d11',
      '--raw-dpi',
      '--dry-run',
      '--json',
    ]);
    expect(live.command).toBe('live');
    expect(live.query.map).toBe('blitz');
    expect(live.query.mode).toBe('ctf');
    expect(live.query.netgraph).toBe(true);
    expect(live.query.playtest).toBe(true);
    expect(live.query.blitzOpen).toBe('dusk');
    expect(live.query.remasters).toEqual([{ key: 'airtime', value: 'night' }]);
    expect(live.window.fullscreen).toBe(true);
    expect(live.window.gpuBackend).toBe('d3d11');
    expect(live.window.rawDpi).toBe(true);
    expect(live.dryRun).toBe(true);
    expect(live.json).toBe(true);

    const scrimPos = parseDesktopCliArgs(['scrim', 'er33t-vs-dop', '--vsync']);
    expect(scrimPos.command).toBe('scrim');
    expect(scrimPos.scrimInput).toBe('er33t-vs-dop');
    expect(scrimPos.window.unlockFps).toBe(false);

    const local = parseDesktopCliArgs([
      'local',
      '--lan',
      '--server-port', '28050',
      '--client-port', '28055',
      '--bot-skill', 'pro',
      '--practice',
    ]);
    expect(local.command).toBe('local');
    expect(local.local.lan).toBe(true);
    expect(local.local.serverPort).toBe(28050);
    expect(local.local.clientPort).toBe(28055);
    expect(local.local.botSkill).toBe('pro');
    expect(local.query.practice).toBe(true);

    const shortcut = parseDesktopCliArgs([
      'shortcut',
      '--name', 'DP3 Scrims',
      '--shortcut-profile', 'launcher',
      '--dry-run',
    ]);
    expect(shortcut.command).toBe('shortcut');
    expect(shortcut.shortcut?.name).toBe('DP3 Scrims');
    expect(shortcut.shortcut?.profile).toBe('launcher');
    expect(shortcut.dryRun).toBe(true);

    expect(parseDesktopCliArgs(['--help']).command).toBe('help');
    expect(parseDesktopCliArgs(['doctor']).command).toBe('doctor');
  });

  it('rejects unknown commands, unknown flags, and out-of-range numeric options', () => {
    expect(() => parseDesktopCliArgs(['unknown-cmd'])).toThrow(DesktopValidationError);
    expect(() => parseDesktopCliArgs(['live', '--bogus-flag'])).toThrow(DesktopValidationError);
    expect(() => parseDesktopCliArgs(['live', '--width', '100'])).toThrow(DesktopValidationError);
    expect(() => parseDesktopCliArgs(['live', '--height', '99999'])).toThrow(DesktopValidationError);
    expect(() => parseDesktopCliArgs(['local', '--server-port', '70000'])).toThrow(DesktopValidationError);
    expect(() => parseDesktopCliArgs(['live', '--mode', 'deathmatch'])).toThrow(DesktopValidationError);
    expect(() => parseDesktopCliArgs(['live', '--gpu-backend', 'metal'])).toThrow(DesktopValidationError);
    expect(() => parseDesktopCliArgs(['live', '--runtime', 'safari'])).toThrow(DesktopValidationError);
    expect(() => parseDesktopCliArgs(['live', '--map'])).toThrow(DesktopValidationError);
  });
});

describe('DP3 Standalone Desktop Client — URL, Scrim & Path Sanitization (Security)', () => {
  it('accepts official play.er33t.com, loopback, and private RFC 1918 LAN invite URLs and bare scrim codes', () => {
    expect(parseScrimInput('er33t-vs-dop')).toEqual({
      origin: LIVE_ORIGIN,
      scrimSlug: 'er33t-vs-dop',
    });
    expect(parseScrimInput('#Er33t-Cup')).toEqual({
      origin: LIVE_ORIGIN,
      scrimSlug: 'er33t-cup',
    });
    expect(parseScrimInput('room:room-2')).toEqual({
      origin: LIVE_ORIGIN,
      roomId: 'room-2',
    });
    expect(
      parseScrimInput('https://play.er33t.com/?scrim=er33t-vs-dop&map=blitz&mode=ctf&netgraph=1&blitzOpen=dusk'),
    ).toEqual({
      origin: 'https://play.er33t.com',
      scrimSlug: 'er33t-vs-dop',
      map: 'blitz',
      mode: 'ctf',
      netgraph: true,
      blitzOpen: 'dusk',
    });
    expect(parseScrimInput('https://play.er33t.com/scrim/blitz-cup')).toEqual({
      origin: 'https://play.er33t.com',
      scrimSlug: 'blitz-cup',
    });
    expect(parseScrimInput('http://127.0.0.1:5173/?scrim=local-1')).toEqual({
      origin: 'http://127.0.0.1:5173',
      scrimSlug: 'local-1',
    });
    expect(parseScrimInput('http://localhost:27955/?scrim=local-2')).toEqual({
      origin: 'http://localhost:27955',
      scrimSlug: 'local-2',
    });
    expect(parseScrimInput('http://192.168.1.42:27955/?scrim=lan-cup')).toEqual({
      origin: 'http://192.168.1.42:27955',
      scrimSlug: 'lan-cup',
    });
    expect(parseScrimInput('http://10.0.0.8:27955/?room=room-1')).toEqual({
      origin: 'http://10.0.0.8:27955',
      roomId: 'room-1',
    });
    expect(parseScrimInput('http://172.16.4.9:27955/?scrim=lan-2')).toEqual({
      origin: 'http://172.16.4.9:27955',
      scrimSlug: 'lan-2',
    });

    const built = buildTargetUrl(LIVE_ORIGIN, {
      map: 'airtime',
      mode: 'ctf',
      netgraph: true,
      playtest: true,
      blitzOpen: 'day',
      remasters: [
        { key: 'airtime', value: 'dusk' },
        { key: 'castleOpen', value: 'golden' },
      ],
    });
    expect(built).toBe(
      'https://play.er33t.com/?map=airtime&mode=ctf&netgraph=1&playtest=1&blitzOpen=day&airtime=dusk&castleOpen=golden',
    );
    expect(
      buildTargetUrl(LIVE_ORIGIN, { remasters: [{ key: 'castleOpen', value: 'overcast' }] }),
    ).toBe('https://play.er33t.com/?castleOpen=overcast');
  });

  it('blocks dangerous URI schemes, untrusted domains, metadata IPs, credentials, path traversal, and shell/flag injection', () => {
    const maliciousInputs = [
      '',
      'javascript:alert(1)',
      'file:///C:/Windows/System32/calc.exe',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      'edge://settings',
      'chrome://flags',
      'ms-msdt:/id',
      'ftp://play.er33t.com/?scrim=abc',
      'http://play.er33t.com/?scrim=abc',
      'https://evil.com/?scrim=abc',
      'https://play.er33t.com.evil.com/?scrim=abc',
      'http://169.254.169.254/?scrim=abc',
      'http://172.32.0.1/?scrim=abc',
      'http://8.8.8.8/?scrim=abc',
      'http://127.0.0.2/?scrim=abc',
      'https://user:pass@play.er33t.com/?scrim=abc',
      'https://play.er33t.com/scrim/../../etc/passwd',
      'https://play.er33t.com/%2e%2e/?scrim=abc',
      'https://play.er33t.com/admin?scrim=abc',
      'https://play.er33t.com/?foo=bar',
      'er33t --gpu-launcher=calc.exe',
      '--gpu-launcher=calc.exe',
      'er33t" --no-sandbox',
      'er33t;calc.exe',
      'er33t|whoami',
      'er33t&calc',
      'er33t^calc',
      '$(calc)',
      '`whoami`',
      'er33t\r\n--no-sandbox',
      'er33t\x00evil',
    ];

    for (const payload of maliciousInputs) {
      expect(() => parseScrimInput(payload), `must reject: ${JSON.stringify(payload)}`).toThrow(
        DesktopValidationError,
      );
    }

    expect(() => sanitizeAllowedOrigin('https://evil.example')).toThrow(DesktopValidationError);
    expect(() => sanitizeAllowedOrigin('http://play.er33t.com')).toThrow(DesktopValidationError);
    expect(() => sanitizeAllowedOrigin('https://play.er33t.com/path')).toThrow(DesktopValidationError);
    expect(() => sanitizeAllowedOrigin('https://user@play.er33t.com')).toThrow(DesktopValidationError);
  });

  it('sanitizes Windows paths, browser executables, and shortcut names against injection', () => {
    expect(sanitizeWindowsPath('C:\\Program Files (x86)\\Paintball2\\pball')).toBe(
      path.normalize('C:\\Program Files (x86)\\Paintball2\\pball'),
    );
    expect(sanitizeShortcutName('DP3 Repainted 2.0')).toBe('DP3 Repainted 2.0');

    for (const badPath of [
      '',
      '--flag-path',
      'C:\\pball;calc.exe',
      'C:\\pball$(whoami)',
      'C:\\pball" --no-sandbox',
      'C:\\pball|dir',
      'C:\\pball&whoami',
      'C:\\pball`n',
      'C:\\pball%COMSPEC%',
      'C:\\pball^evil',
      'C:\\pball\r\nevil',
      'C:\\pball\x00',
    ]) {
      expect(() => sanitizeWindowsPath(badPath), `bad path: ${badPath}`).toThrow(DesktopValidationError);
    }

    for (const badName of ['', '../evil', 'DP3;calc', 'DP3"quoted', 'DP3\nLine', '-bad']) {
      expect(() => sanitizeShortcutName(badName), `bad shortcut: ${badName}`).toThrow(DesktopValidationError);
    }

    if (process.platform === 'win32') {
      expect(() => sanitizeBrowserExecutablePath('C:\\Windows\\notepad.txt')).toThrow(DesktopValidationError);
    }
  });
});

describe('DP3 Standalone Desktop Client — Strictly Read-Only pball/ Discovery', () => {
  it('follows deterministic probe priority, counts .bsp maps, and detects featured maps without mutating anything', () => {
    const p1 = 'C:\\Paintball2\\pball';
    const p2 = 'C:\\Users\\mrhed\\Sandbox\\DP3\\DP3-RTX-main\\Q2RTX\\pball';
    const fsProbe = createMockPballFs(
      {
        [p1]: ['maps'],
        [path.join(p1, 'maps')]: ['readme.txt'], // 0 .bsp maps -> skipped!
        [p2]: ['maps', 'textures', 'sound', 'models'],
        [path.join(p2, 'maps')]: ['pbcup.bsp', 'blitz.bsp', 'airtime.BSP', 'notes.txt', 'subdir'],
        [path.join(p2, 'maps', 'subdir')]: [],
        [path.join(p2, 'textures')]: [],
        [path.join(p2, 'sound')]: [],
        [path.join(p2, 'models')]: [],
      },
      [
        path.join(p1, 'maps', 'readme.txt'),
        path.join(p2, 'maps', 'pbcup.bsp'),
        path.join(p2, 'maps', 'blitz.bsp'),
        path.join(p2, 'maps', 'airtime.BSP'),
        path.join(p2, 'maps', 'notes.txt'),
      ],
    );

    const res = discoverPballMounts({
      env: {},
      fsProbe,
    });

    expect(res.readOnly).toBe(true);
    expect(res.fallbackMode).toBeNull();
    expect(res.selected?.path).toBe(path.normalize(p2));
    expect(res.selected?.bspCount).toBe(3);
    expect(res.selected?.featuredMaps).toEqual(['pbcup', 'blitz', 'airtime']);
    expect(res.selected?.assetDirs).toEqual(['textures', 'sound', 'models']);
    // Empty maps/ dir in C:\Paintball2\pball was probed and cleanly rejected
    const p1Probe = res.candidates.find((c) => c.path.toLowerCase() === p1.toLowerCase());
    expect(p1Probe?.valid).toBe(false);
    expect(p1Probe?.reason).toMatch(/No \.bsp maps/i);
  });

  it('prefers explicit --pball-dir and DP3_PBALL_DIR over standard directories and falls back cleanly when none exist', () => {
    const customDir = 'D:\\CustomDP2\\pball';
    const fsProbe = createMockPballFs(
      {
        [customDir]: ['maps'],
        [path.join(customDir, 'maps')]: ['castle1.bsp'],
      },
      [path.join(customDir, 'maps', 'castle1.bsp')],
    );

    const envRes = discoverPballMounts({
      env: { DP3_PBALL_DIR: customDir },
      fsProbe,
    });
    expect(envRes.selected?.source).toBe('env');
    expect(envRes.selected?.path).toBe(path.normalize(customDir));

    const emptyProbe = createMockPballFs({}, []);
    const noneRes = discoverPballMounts({ env: {}, fsProbe: emptyProbe });
    expect(noneRes.selected).toBeNull();
    expect(noneRes.fallbackMode).toBe('builtin_speedball');
  });

  it('verifies real filesystem probing is strictly read-only (zero mutations or created files)', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-desktop-pball-ro-'));
    try {
      const mapsDir = path.join(tmpRoot, 'maps');
      fs.mkdirSync(mapsDir, { recursive: true });
      const dummyBsp = path.join(mapsDir, 'pbcup.bsp');
      fs.writeFileSync(dummyBsp, 'clean-room-test-placeholder', 'utf8');
      const beforeStat = fs.statSync(dummyBsp);

      const res = discoverPballMounts({
        explicitDir: tmpRoot,
        env: {},
        standardPaths: [],
      });

      const afterStat = fs.statSync(dummyBsp);
      expect(res.readOnly).toBe(true);
      expect(res.selected?.valid).toBe(true);
      expect(res.selected?.bspCount).toBe(1);
      expect(res.selected?.featuredMaps).toEqual(['pbcup']);
      expect(fs.readdirSync(tmpRoot)).toEqual(['maps']);
      expect(fs.readdirSync(mapsDir)).toEqual(['pbcup.bsp']);
      expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
      expect(afterStat.size).toBe(beforeStat.size);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('DP3 Standalone Desktop Client — Browser & Edge WebView2 Runtime Detection', () => {
  it('detects Edge, Chrome, Brave in priority order and selects highest Edge WebView2 version', () => {
    const edgeExe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    const chromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const wvRoot = 'C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application';
    const wvOld = path.join(wvRoot, '140.0.1.0', 'msedgewebview2.exe');
    const wvNew = path.join(wvRoot, '159.0.4402.78', 'msedgewebview2.exe');

    const fsProbe = createMockRuntimeFs(
      [edgeExe, chromeExe, wvOld, wvNew],
      { [wvRoot]: ['140.0.1.0', '159.0.4402.78', 'SetupMetrics'] },
    );

    const autoDiscovery = detectDesktopRuntimes({
      preference: 'auto',
      env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files' },
      fsProbe,
    });
    expect(autoDiscovery.selected?.kind).toBe('edge');
    expect(autoDiscovery.available.map((r) => r.kind)).toEqual(['edge', 'chrome']);
    expect(autoDiscovery.webView2.installed).toBe(true);
    expect(autoDiscovery.webView2.version).toBe('159.0.4402.78');
    expect(autoDiscovery.webView2.executablePath).toBe(wvNew);

    const chromePref = detectDesktopRuntimes({
      preference: 'chrome',
      env: { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files' },
      fsProbe,
    });
    expect(chromePref.selected?.kind).toBe('chrome');

    const noWv = detectWebView2Runtime({}, createMockRuntimeFs([]));
    expect(noWv.installed).toBe(false);
    expect(noWv.version).toBeNull();
  });

  it('rejects nonexistent custom --browser-path executables', () => {
    expect(() =>
      detectDesktopRuntimes({
        browserPath: 'C:\\Missing\\browser.exe',
        fsProbe: createMockRuntimeFs([]),
      }),
    ).toThrow(DesktopValidationError);
  });
});

describe('DP3 Standalone Desktop Client — Flag Generation & Dry-Run Launch Plans', () => {
  const edgeExe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const chromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const mockRuntimeFs = createMockRuntimeFs([edgeExe, chromeExe]);
  const mockEnv = {
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    ProgramFiles: 'C:\\Program Files',
    LOCALAPPDATA: 'C:\\Users\\TestPlayer\\AppData\\Local',
    USERPROFILE: 'C:\\Users\\TestPlayer',
  };

  it('generates isolated profile, WebGPU, high-refresh, and Edge-clean flags cleanly', () => {
    const cfg = parseDesktopCliArgs([
      'live',
      '--map', 'blitz',
      '--mode', 'ctf',
      '--netgraph',
      '--blitz-open', 'dusk',
      '--gpu-backend', 'd3d11',
      '--raw-dpi',
      '--width', '1920',
      '--height', '1080',
      '--dry-run',
    ]);

    const plan = buildLaunchPlan(cfg, {
      env: mockEnv,
      runtimeOptions: { fsProbe: mockRuntimeFs },
      pballOptions: { fsProbe: createMockPballFs({}, []) },
    });

    expect(plan.dryRun).toBe(true);
    expect(plan.profile).toBe('live');
    expect(plan.targetUrl).toBe('https://play.er33t.com/?map=blitz&mode=ctf&netgraph=1&blitzOpen=dusk');
    expect(plan.profileDir).toBe(path.normalize('C:\\Users\\TestPlayer\\AppData\\Local\\DP3-Repainted\\profile'));
    expect(plan.browserArgs).toContain(`--app=${plan.targetUrl}`);
    expect(plan.browserArgs).toContain(`--user-data-dir=${plan.profileDir}`);
    expect(plan.browserArgs).toContain('--enable-unsafe-webgpu');
    expect(plan.browserArgs).toContain('--disable-frame-rate-limit');
    expect(plan.browserArgs).toContain('--disable-gpu-vsync');
    expect(plan.browserArgs).toContain('--use-angle=d3d11');
    expect(plan.browserArgs).toContain('--force-device-scale-factor=1');
    expect(plan.browserArgs).toContain('--window-size=1920,1080');
    expect(plan.browserArgs).toContain('--disable-features=msEdgeSidebarV2,EdgeCollections,Translate');

    // Verify --vsync + --fullscreen + Chrome runtime override
    const vsyncFlags = buildBrowserFlags(
      'https://play.er33t.com/',
      plan.profileDir,
      { kind: 'chrome', name: 'Chrome', executablePath: chromeExe, source: 'detected' },
      { ...cfg.window, unlockFps: false, fullscreen: true, rawDpi: false, gpuBackend: 'auto' },
    );
    expect(vsyncFlags).not.toContain('--disable-frame-rate-limit');
    expect(vsyncFlags).not.toContain('--disable-gpu-vsync');
    expect(vsyncFlags).toContain('--start-fullscreen');
    expect(vsyncFlags).toContain('--disable-features=Translate');
  });

  it('builds local LAN/offline launch plans with read-only DP3_PBALL_DIR and rejects colliding ports', async () => {
    const pballPath = 'C:\\Paintball2\\pball';
    const pballFs = createMockPballFs(
      {
        [pballPath]: ['maps'],
        [path.join(pballPath, 'maps')]: ['pbcup.bsp', 'airtime.bsp'],
      },
      [path.join(pballPath, 'maps', 'pbcup.bsp'), path.join(pballPath, 'maps', 'airtime.bsp')],
    );

    const cfg = parseDesktopCliArgs([
      'local',
      '--lan',
      '--map', 'airtime',
      '--bot-skill', 'pro',
      '--dry-run',
    ]);
    const result = await runDesktopCommand(cfg, REPO_ROOT, {
      env: mockEnv,
      runtimeOptions: { fsProbe: mockRuntimeFs },
      pballOptions: { fsProbe: pballFs },
    });

    expect(result.kind).toBe('launch');
    expect(result.launched).toBe(false);
    expect(result.plan?.profile).toBe('local');
    expect(result.plan?.localServer?.enabled).toBe(true);
    expect(result.plan?.localServer?.readOnlyPballDir).toBe(path.normalize(pballPath));
    expect(result.plan?.localServer?.env.DP3_PBALL_DIR).toBe(path.normalize(pballPath));
    expect(result.plan?.localServer?.env.DP3_BOT_SKILL).toBe('pro');
    expect(result.plan?.localServer?.clientHost).toBe('0.0.0.0');
    expect(result.plan?.targetUrl).toBe('http://127.0.0.1:27955/?map=airtime');

    const badPorts = parseDesktopCliArgs(['local', '--server-port', '27950', '--client-port', '27950', '--dry-run']);
    expect(() =>
      buildLaunchPlan(badPorts, {
        env: mockEnv,
        runtimeOptions: { fsProbe: mockRuntimeFs },
        pballOptions: { fsProbe: pballFs },
      }),
    ).toThrow(DesktopValidationError);
  });

  it('runs host doctor command cleanly without opening any interactive window', async () => {
    const res = await runDesktopCommand(createDefaultConfig('doctor'), REPO_ROOT);
    expect(res.kind).toBe('doctor');
    expect(res.doctor?.pball.readOnly).toBe(true);
    expect(res.doctor?.nodeVersion).toMatch(/^v\d+/);
    if (process.platform === 'win32') {
      expect(res.doctor?.runtimes.available.length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('DP3 Standalone Desktop Client — Windows Shortcut Creator & PowerShell Dry-Run', () => {
  it('builds deterministic shortcut plans and executes create-shortcut.ps1 -DryRun with zero created files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-shortcut-dry-'));
    try {
      const cfg = parseDesktopCliArgs([
        'shortcut',
        '--name', 'DP3 Repainted',
        '--target-dir', tmpDir,
        '--map', 'pbcup',
        '--netgraph',
        '--fullscreen',
        '--dry-run',
      ]);

      const plan = buildShortcutPlan(cfg, { repoRoot: REPO_ROOT });
      expect(plan.dryRun).toBe(true);
      expect(plan.shortcutPath).toBe(path.join(tmpDir, 'DP3 Repainted.lnk'));
      expect(plan.targetPath).toBe(path.join(REPO_ROOT, 'apps', 'desktop', 'bin', 'dp3-desktop.cmd'));
      expect(plan.argumentString).toBe('live --map pbcup --netgraph --fullscreen');
      expect(plan.powershellArgs).toContain('-DryRun');

      if (process.platform === 'win32') {
        const psExe = fs.existsSync('C:\\Program Files\\PowerShell\\7\\pwsh.exe')
          ? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
          : 'powershell.exe';
        const stdout = execFileSync(psExe, plan.powershellArgs, {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15_000,
        });
        const parsed = JSON.parse(stdout) as { ok: boolean; dryRun: boolean; created: boolean; shortcutPath: string };
        expect(parsed.ok).toBe(true);
        expect(parsed.dryRun).toBe(true);
        expect(parsed.created).toBe(false);
        expect(parsed.shortcutPath).toBe(plan.shortcutPath);
        expect(fs.existsSync(plan.shortcutPath)).toBe(false);

        // Verify script itself rejects shell and cmd.exe metacharacter injection in -Arguments
        for (const badArg of ['live; calc.exe', 'live %COMSPEC%', 'live ^& calc.exe']) {
          expect(
            () =>
              execFileSync(
                psExe,
                [
                  '-NoProfile',
                  '-NonInteractive',
                  '-ExecutionPolicy',
                  'Bypass',
                  '-File',
                  plan.powershellScriptPath,
                  '-ShortcutPath',
                  plan.shortcutPath,
                  '-Arguments',
                  badArg,
                  '-DryRun',
                ],
                { encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 15_000 },
              ),
            `create-shortcut.ps1 must reject: ${badArg}`,
          ).toThrow();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('DP3 Standalone Desktop Client — Local Companion Proxy & Loopback Launcher Hub', () => {
  it('serves static client files, blocks path traversal, and proxies /api/health cleanly on loopback', async () => {
    const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-local-proxy-'));
    const mockBackend = http.createServer((req, res) => {
      if (req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'dp3-web', tickRate: 64 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockBackend.listen(0, '127.0.0.1', () => resolve()));
    const backendAddr = mockBackend.address();
    const backendPort = typeof backendAddr === 'object' && backendAddr ? backendAddr.port : 0;

    fs.writeFileSync(path.join(tmpDist, 'index.html'), '<!doctype html><title>DP3 Local</title>', 'utf8');
    const proxy = await createLocalClientProxy({
      clientDistDir: tmpDist,
      serverHost: '127.0.0.1',
      serverPort: backendPort,
      listenHost: '127.0.0.1',
      listenPort: 0,
    });

    try {
      expect(resolveSafeStaticFile(tmpDist, '/../package.json')).toBeNull();
      expect(resolveSafeStaticFile(tmpDist, '/%2e%2e/package.json')).toBeNull();

      const indexRes = await fetch(`${proxy.url}/`);
      expect(indexRes.status).toBe(200);
      expect(await indexRes.text()).toContain('DP3 Local');

      const spaRes = await fetch(`${proxy.url}/scrim/er33t-scrim`);
      expect(spaRes.status).toBe(200);
      expect(await spaRes.text()).toContain('DP3 Local');

      const rawGetStatus = (rawPath: string): Promise<number> =>
        new Promise((resolve, reject) => {
          const req = http.request(
            { hostname: '127.0.0.1', port: proxy.port, path: rawPath, method: 'GET' },
            (res) => {
              res.resume();
              resolve(res.statusCode ?? 0);
            },
          );
          req.on('error', reject);
          req.end();
        });

      expect(await rawGetStatus('/../package.json')).toBe(403);
      expect(await rawGetStatus('/%2e%2e/package.json')).toBe(403);

      const healthRes = await fetch(`${proxy.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { ok: boolean; tickRate: number };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.tickRate).toBe(64);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => mockBackend.close(() => resolve()));
      fs.rmSync(tmpDist, { recursive: true, force: true });
    }
  });

  it('enforces CSRF session token and input sanitization on loopback Launcher Hub without spawning browsers', async () => {
    const edgeExe = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    const capturedPlans: DesktopLaunchPlan[] = [];

    const hub = await startLauncherHub({
      repoRoot: REPO_ROOT,
      listenPort: 0,
      deps: {
        env: {
          'ProgramFiles(x86)': 'C:\\Program Files (x86)',
          LOCALAPPDATA: 'C:\\Users\\TestPlayer\\AppData\\Local',
        },
        runtimeOptions: { fsProbe: createMockRuntimeFs([edgeExe]) },
        pballOptions: { fsProbe: createMockPballFs({}, []) },
      },
      onLaunchPlan: (plan) => {
        capturedPlans.push(plan);
      },
    });

    try {
      const pageRes = await fetch(hub.url);
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get('content-security-policy')).toMatch(/script-src 'nonce-/);
      expect(await pageRes.text()).toContain('DP3: Repainted');

      const statusRes = await fetch(`${hub.url}api/launcher/status`);
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as { ok: boolean; pball: { readOnly: boolean } };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.pball.readOnly).toBe(true);

      // Missing CSRF token -> 403
      const noTokenRes = await fetch(`${hub.url}api/launcher/launch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: 'live' }),
      });
      expect(noTokenRes.status).toBe(403);
      expect(capturedPlans.length).toBe(0);

      // Valid token + malicious scrim URL -> 400
      const badScrimRes = await fetch(`${hub.url}api/launcher/launch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-DP3-Launcher-Token': hub.sessionToken,
        },
        body: JSON.stringify({ profile: 'scrim', scrimInput: 'javascript:alert(1)' }),
      });
      expect(badScrimRes.status).toBe(400);
      expect(capturedPlans.length).toBe(0);

      // Valid token + valid scrim invite -> 200 and dispatched sanitized launch plan
      const okScrimRes = await fetch(`${hub.url}api/launcher/launch`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-DP3-Launcher-Token': hub.sessionToken,
        },
        body: JSON.stringify({
          profile: 'scrim',
          scrimInput: 'https://play.er33t.com/?scrim=er33t-scrim',
          netgraph: true,
          fullscreen: true,
        }),
      });
      expect(okScrimRes.status).toBe(200);
      expect(capturedPlans.length).toBe(1);
      expect(capturedPlans[0].targetUrl).toBe('https://play.er33t.com/?scrim=er33t-scrim&netgraph=1');
      expect(capturedPlans[0].browserArgs).toContain('--start-fullscreen');
    } finally {
      await hub.close();
    }
  });

  it('boots real local @dp3/server + static proxy cleanly on ephemeral ports and tears down without spawning a browser', async () => {
    const clientDistIndex = path.join(REPO_ROOT, 'apps', 'client', 'dist', 'index.html');
    if (!fs.existsSync(clientDistIndex)) return;

    const getFreePort = (): Promise<number> =>
      new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          srv.close((err) => (err ? reject(err) : resolve(port)));
        });
      });

    const serverPort = await getFreePort();
    const clientPort = await getFreePort();

    const stack = await startLocalGameStack(REPO_ROOT, {
      enabled: true,
      readOnlyPballDir: null,
      serverHost: '127.0.0.1',
      serverPort,
      clientHost: '127.0.0.1',
      clientPort,
      lan: false,
      env: {
        DP3_HOST: '127.0.0.1',
        DP3_PORT: String(serverPort),
      },
      clientUrl: `http://127.0.0.1:${clientPort}`,
      healthUrl: `http://127.0.0.1:${serverPort}/api/health`,
    });

    try {
      expect(stack.usingViteFallback).toBe(false);
      const htmlRes = await fetch(`${stack.clientUrl}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toMatch(/<!doctype html>/i);

      const healthRes = await fetch(`${stack.clientUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; service: string; tickRate: number };
      expect(health.ok).toBe(true);
      expect(health.service).toBe('dp3-web');
      expect(health.tickRate).toBe(64);
    } finally {
      await stack.stop();
    }
  }, 20_000);
});

describe('DP3 Standalone Desktop Client — Blueprint & Clean-Room Hygiene', () => {
  it('ships valid Tauri v2 blueprint manifest and zero retail DP2 asset files under apps/desktop', () => {
    const tauriConfPath = path.join(REPO_ROOT, 'apps', 'desktop', 'tauri-blueprint', 'tauri.conf.json');
    const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, 'utf8')) as {
      productName: string;
      app: { windows: Array<{ url: string; additionalBrowserArgs: string }> };
    };
    expect(tauriConf.productName).toBe('DP3 Repainted');
    expect(tauriConf.app.windows[0].url).toBe('https://play.er33t.com/');
    expect(tauriConf.app.windows[0].additionalBrowserArgs).toContain('--enable-unsafe-webgpu');

    const forbiddenExt = /\.(?:bsp|tga|wal|wav|pak|md2|md3|iqm|pcx|dm2)$/i;
    const walk = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'dist' || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walk(full));
        else files.push(full);
      }
      return files;
    };
    const desktopFiles = walk(path.join(REPO_ROOT, 'apps', 'desktop'));
    expect(desktopFiles.filter((f) => forbiddenExt.test(f))).toEqual([]);
  });
});
