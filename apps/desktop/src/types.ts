export const LIVE_ORIGIN = 'https://play.er33t.com';

export const GAME_MODES = [
  'ctf',
  'elim',
  'duel',
  'instagib',
  'koth',
  'tdm',
  'siege',
  'pong',
] as const;

export type DesktopGameMode = (typeof GAME_MODES)[number];

export const BLITZ_OPEN_MODES = ['day', 'dusk', 'night', 'stock'] as const;
export type BlitzOpenMode = (typeof BLITZ_OPEN_MODES)[number];

export const REMASTER_FLAG_KEYS = [
  'blitzOpen',
  'castleOpen',
  'airtimeOpen',
  'castle1Open',
  'propaint2Open',
  'castle1',
  'propaint2',
  'airtime',
  'remaster',
] as const;
export type RemasterFlagKey = (typeof REMASTER_FLAG_KEYS)[number];

export const REMASTER_FLAG_VALUES = [
  'day',
  'dusk',
  'night',
  'overcast',
  'golden',
  'stock',
  'on',
  'off',
  '1',
  '0',
] as const;
export type RemasterFlagValue = (typeof REMASTER_FLAG_VALUES)[number];

export const GPU_BACKENDS = ['auto', 'd3d11', 'd3d11on12', 'vulkan', 'gl'] as const;
export type GpuBackend = (typeof GPU_BACKENDS)[number];

export const RUNTIME_PREFERENCES = ['auto', 'edge', 'chrome', 'brave'] as const;
export type RuntimePreference = (typeof RUNTIME_PREFERENCES)[number];

export type BrowserRuntimeKind = 'edge' | 'chrome' | 'brave' | 'custom';

export type LaunchProfileKind = 'live' | 'scrim' | 'local' | 'launcher';

export type CliCommand = 'live' | 'scrim' | 'local' | 'launcher' | 'doctor' | 'shortcut' | 'help';

export interface RemasterOverride {
  key: RemasterFlagKey;
  value: RemasterFlagValue;
}

export interface BrowserRuntimeInfo {
  kind: BrowserRuntimeKind;
  name: string;
  executablePath: string;
  source: 'override' | 'detected';
}

export interface WebView2RuntimeInfo {
  installed: boolean;
  version: string | null;
  executablePath: string | null;
  rootDir: string | null;
}

export interface DesktopRuntimeDiscovery {
  selected: BrowserRuntimeInfo | null;
  available: BrowserRuntimeInfo[];
  webView2: WebView2RuntimeInfo;
}

export interface PballCandidateProbe {
  path: string;
  source: 'cli' | 'env' | 'standard' | 'repo-relative';
  exists: boolean;
  isDirectory: boolean;
  readable: boolean;
  mapsDirExists: boolean;
  bspCount: number;
  featuredMaps: string[];
  assetDirs: string[];
  valid: boolean;
  reason?: string;
}

export interface PballDiscoveryResult {
  readOnly: true;
  selected: PballCandidateProbe | null;
  fallbackMode: 'builtin_speedball' | null;
  candidates: PballCandidateProbe[];
}

export interface LaunchQueryOptions {
  map?: string;
  mode?: DesktopGameMode;
  room?: string;
  scrim?: string;
  netgraph?: boolean;
  playtest?: boolean;
  spectate?: boolean;
  practice?: boolean;
  armory?: boolean;
  blitzOpen?: BlitzOpenMode;
  remasters?: RemasterOverride[];
}

export interface WindowAndGpuOptions {
  fullscreen: boolean;
  maximized: boolean;
  width: number;
  height: number;
  unlockFps: boolean;
  webgpu: boolean;
  gpuBackend: GpuBackend;
  rawDpi: boolean;
  profileDir?: string;
}

export interface LocalServerOptions {
  host: string;
  serverPort: number;
  clientPort: number;
  lan: boolean;
  botSkill?: 'easy' | 'normal' | 'pro' | 'adaptive';
}

export interface DesktopLaunchConfig {
  command: CliCommand;
  runtime: RuntimePreference;
  browserPath?: string;
  pballDir?: string;
  scrimInput?: string;
  origin?: string;
  query: LaunchQueryOptions;
  window: WindowAndGpuOptions;
  local: LocalServerOptions;
  dryRun: boolean;
  json: boolean;
  shortcut?: {
    name: string;
    targetDir?: string;
    profile: 'live' | 'local' | 'launcher';
  };
}

export interface LocalServerPlan {
  enabled: boolean;
  readOnlyPballDir: string | null;
  serverHost: string;
  serverPort: number;
  clientHost: string;
  clientPort: number;
  lan: boolean;
  env: Record<string, string>;
  clientUrl: string;
  healthUrl: string;
}

export interface DesktopLaunchPlan {
  profile: LaunchProfileKind;
  targetUrl: string;
  origin: string;
  runtime: BrowserRuntimeInfo;
  webView2: WebView2RuntimeInfo;
  profileDir: string;
  browserArgs: string[];
  pball: PballDiscoveryResult;
  localServer: LocalServerPlan | null;
  dryRun: boolean;
  notes: string[];
}

export interface ShortcutPlan {
  name: string;
  shortcutPath: string;
  targetPath: string;
  workingDirectory: string;
  arguments: string[];
  argumentString: string;
  description: string;
  dryRun: boolean;
  powershellScriptPath: string;
  powershellArgs: string[];
}
