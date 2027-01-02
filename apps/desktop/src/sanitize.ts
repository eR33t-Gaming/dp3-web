import path from 'node:path';
import {
  BLITZ_OPEN_MODES,
  GAME_MODES,
  LIVE_ORIGIN,
  REMASTER_FLAG_KEYS,
  REMASTER_FLAG_VALUES,
  type BlitzOpenMode,
  type DesktopGameMode,
  type LaunchQueryOptions,
  type RemasterFlagKey,
  type RemasterFlagValue,
  type RemasterOverride,
} from './types.js';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const SHELL_META_RE = /["'`$&|;<>()^]/;
const URL_FORBIDDEN_CHARS_RE = /["'`$|;<>()^]/;
const SAFE_MAP_OR_ROOM_RE = /^[A-Za-z0-9_-]{1,32}$/;
const SCRIM_SLUG_RE = /^[a-z0-9-]{2,32}$/;
const SAFE_SHORTCUT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const ENCODED_TRAVERSAL_RE = /(?:^|\/|\\|\.)\.\.(?:\/|\\|$)|%2e%2e|%252e|%5c|%2f\.\./i;
const WINDOWS_EXE_RE = /\.(?:exe|cmd|bat)$/i;

const GAME_MODE_SET = new Set<string>(GAME_MODES);
const BLITZ_OPEN_SET = new Set<string>(BLITZ_OPEN_MODES);
const REMASTER_KEY_SET = new Set<string>(REMASTER_FLAG_KEYS);
const REMASTER_VALUE_SET = new Set<string>(REMASTER_FLAG_VALUES);

export class DesktopValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DesktopValidationError';
  }
}

export function assertNoControlOrShellChars(value: string, label: string): void {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new DesktopValidationError(`${label} contains forbidden control characters.`);
  }
  if (SHELL_META_RE.test(value)) {
    throw new DesktopValidationError(`${label} contains forbidden shell or quote characters.`);
  }
}

export function assertNoUrlForbiddenChars(value: string, label: string): void {
  if (CONTROL_CHAR_RE.test(value)) {
    throw new DesktopValidationError(`${label} contains forbidden control characters.`);
  }
  if (URL_FORBIDDEN_CHARS_RE.test(value)) {
    throw new DesktopValidationError(`${label} contains forbidden shell or quote characters.`);
  }
}

export function isPrivateIpv4Host(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
    octets.push(n);
  }
  const [a, b] = octets;
  // Loopback 127.0.0.1 only (avoid 127.0.0.0/8 surprises beyond explicit 127.0.0.1)
  if (a === 127 && b === 0 && octets[2] === 0 && octets[3] === 1) return true;
  // RFC 1918 private LAN ranges (explicitly excludes 169.254.x.x link-local/cloud metadata)
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost';
}

export function isAllowedLiveOrigin(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    url.hostname.toLowerCase() === 'play.er33t.com' &&
    (url.port === '' || url.port === '443')
  );
}

export function isAllowedLocalOrLanOrigin(url: URL): boolean {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  if (!isLoopbackHostname(host) && !isPrivateIpv4Host(host)) return false;
  if (url.port !== '') {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

/**
 * Validates and canonicalizes an allowlisted DP3 server origin:
 * - `https://play.er33t.com` (official live server)
 * - `http://127.0.0.1[:port]` / `http://localhost[:port]` (local practice)
 * - `http://<rfc1918-lan-ipv4>[:port]` (LAN scrim/host)
 */
export function sanitizeAllowedOrigin(rawOrigin: string): string {
  const trimmed = rawOrigin.trim();
  if (!trimmed) {
    throw new DesktopValidationError('Origin must not be empty.');
  }
  if (WHITESPACE_RE.test(trimmed)) {
    throw new DesktopValidationError('Origin must not contain whitespace.');
  }
  assertNoControlOrShellChars(trimmed, 'Origin');
  if (trimmed.startsWith('-')) {
    throw new DesktopValidationError('Origin must not start with a flag prefix.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DesktopValidationError(`Invalid URL origin: "${trimmed}".`);
  }

  if (parsed.username || parsed.password) {
    throw new DesktopValidationError('URL credentials are not allowed.');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new DesktopValidationError('Origin must not include a path.');
  }
  if (parsed.search || parsed.hash) {
    throw new DesktopValidationError('Origin must not include query parameters or fragments.');
  }

  if (!isAllowedLiveOrigin(parsed) && !isAllowedLocalOrLanOrigin(parsed)) {
    throw new DesktopValidationError(
      `Disallowed host or protocol "${parsed.origin}". Only https://play.er33t.com, localhost/127.0.0.1, or private RFC 1918 LAN IPv4 addresses are allowed.`,
    );
  }

  return parsed.origin;
}

export function sanitizeMapName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || !SAFE_MAP_OR_ROOM_RE.test(trimmed)) {
    throw new DesktopValidationError(
      `Invalid map name "${raw}". Expected 1-32 alphanumeric, underscore, or hyphen characters.`,
    );
  }
  return trimmed;
}

export function sanitizeRoomId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('-') || !SAFE_MAP_OR_ROOM_RE.test(trimmed)) {
    throw new DesktopValidationError(
      `Invalid room ID "${raw}". Expected 1-32 alphanumeric, underscore, or hyphen characters.`,
    );
  }
  return trimmed;
}

export function sanitizeGameMode(raw: string): DesktopGameMode {
  const normalized = raw.trim().toLowerCase();
  if (!GAME_MODE_SET.has(normalized)) {
    throw new DesktopValidationError(
      `Invalid game mode "${raw}". Expected one of: ${GAME_MODES.join(', ')}.`,
    );
  }
  return normalized as DesktopGameMode;
}

export function sanitizeScrimSlug(raw: string): string {
  const stripped = raw.trim().replace(/^#/, '').toLowerCase();
  if (!stripped || stripped.startsWith('-') || !SCRIM_SLUG_RE.test(stripped)) {
    throw new DesktopValidationError(
      `Invalid scrim code "${raw}". Expected 2-32 lowercase letters, digits, or hyphens (not starting with "-").`,
    );
  }
  return stripped;
}

export function sanitizeBlitzOpenMode(raw: string): BlitzOpenMode {
  const normalized = raw.trim().toLowerCase();
  if (!BLITZ_OPEN_SET.has(normalized)) {
    throw new DesktopValidationError(
      `Invalid blitzOpen value "${raw}". Expected one of: ${BLITZ_OPEN_MODES.join(', ')}.`,
    );
  }
  return normalized as BlitzOpenMode;
}

export function sanitizeRemasterOverride(raw: string): RemasterOverride {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new DesktopValidationError('Remaster override must not be empty.');
  }
  assertNoControlOrShellChars(trimmed, 'Remaster override');
  const eqIdx = trimmed.indexOf('=');
  const rawKey = eqIdx >= 0 ? trimmed.slice(0, eqIdx).trim() : 'remaster';
  const rawVal = eqIdx >= 0 ? trimmed.slice(eqIdx + 1).trim().toLowerCase() : trimmed.toLowerCase();

  if (!REMASTER_KEY_SET.has(rawKey)) {
    throw new DesktopValidationError(
      `Unsupported remaster flag key "${rawKey}". Allowed keys: ${REMASTER_FLAG_KEYS.join(', ')}.`,
    );
  }
  if (!REMASTER_VALUE_SET.has(rawVal)) {
    throw new DesktopValidationError(
      `Unsupported remaster flag value "${rawVal}". Allowed values: ${REMASTER_FLAG_VALUES.join(', ')}.`,
    );
  }
  return {
    key: rawKey as RemasterFlagKey,
    value: rawVal as RemasterFlagValue,
  };
}

export interface ParsedScrimTarget {
  origin: string;
  scrimSlug?: string;
  roomId?: string;
  map?: string;
  mode?: DesktopGameMode;
  spectate?: boolean;
  netgraph?: boolean;
  playtest?: boolean;
  blitzOpen?: BlitzOpenMode;
}

/**
 * Parses either:
 * - A bare scrim code / slug (`er33t-vs-dop`, `#alpha-scrim`)
 * - A bare room code prefixed with `room:` (`room:room-2`)
 * - A full allowlisted invite URL (`https://play.er33t.com/?scrim=...`,
 *   `https://play.er33t.com/scrim/<slug>`, `http://127.0.0.1:5173/?scrim=...`,
 *   or RFC 1918 LAN `http://192.168.1.20:27955/?scrim=...`)
 *
 * Strictly rejects non-allowlisted origins, dangerous URI schemes, credentials,
 * path traversal, shell metacharacters, and Chromium argument injection.
 */
export function parseScrimInput(
  rawInput: string,
  defaultOrigin = LIVE_ORIGIN,
): ParsedScrimTarget {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new DesktopValidationError('Scrim invite URL or room code must not be empty.');
  }
  if (WHITESPACE_RE.test(trimmed)) {
    throw new DesktopValidationError('Scrim invite input must not contain whitespace.');
  }
  assertNoUrlForbiddenChars(trimmed, 'Scrim invite input');
  if (trimmed.startsWith('-')) {
    throw new DesktopValidationError('Scrim invite input must not start with "-".');
  }
  if (ENCODED_TRAVERSAL_RE.test(trimmed)) {
    throw new DesktopValidationError('Scrim invite input must not contain path traversal segments.');
  }

  const safeDefaultOrigin = sanitizeAllowedOrigin(defaultOrigin);

  // Explicit room:<id> shorthand
  if (/^room:/i.test(trimmed)) {
    assertNoControlOrShellChars(trimmed, 'Scrim room input');
    return {
      origin: safeDefaultOrigin,
      roomId: sanitizeRoomId(trimmed.slice(5)),
    };
  }

  // Detect any URI scheme (`scheme:...`) before treating as bare slug
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new DesktopValidationError(`Malformed scrim invite URL: "${trimmed}".`);
    }

    if (parsed.username || parsed.password) {
      throw new DesktopValidationError('Scrim invite URL must not contain credentials.');
    }
    if (!isAllowedLiveOrigin(parsed) && !isAllowedLocalOrLanOrigin(parsed)) {
      throw new DesktopValidationError(
        `Disallowed scrim URL host or scheme "${parsed.protocol}//${parsed.host}". Only https://play.er33t.com, localhost/127.0.0.1, or private LAN IPv4 hosts are allowed.`,
      );
    }

    // Only root `/` or `/scrim/<slug>` paths are permitted on invite URLs
    let pathScrimSlug: string | undefined;
    if (parsed.pathname !== '/' && parsed.pathname !== '') {
      const m = /^\/scrim\/([A-Za-z0-9-]+)\/?$/i.exec(parsed.pathname);
      if (!m) {
        throw new DesktopValidationError(
          `Unsupported scrim invite path "${parsed.pathname}". Expected "/" or "/scrim/<slug>".`,
        );
      }
      pathScrimSlug = sanitizeScrimSlug(m[1]);
    }

    const params = parsed.searchParams;
    const rawScrim = params.get('scrim');
    const rawRoom = params.get('room');
    const rawMap = params.get('map');
    const rawMode = params.get('mode');
    const rawSpectate = params.get('spectate');
    const rawNetgraph = params.get('netgraph');
    const rawPlaytest = params.get('playtest');
    const rawBlitzOpen = params.get('blitzOpen');

    const scrimSlug = rawScrim !== null ? sanitizeScrimSlug(rawScrim) : pathScrimSlug;
    const roomId = !scrimSlug && rawRoom !== null ? sanitizeRoomId(rawRoom) : undefined;

    if (!scrimSlug && !roomId) {
      throw new DesktopValidationError(
        'Scrim invite URL must include a valid ?scrim=<code>, /scrim/<code>, or ?room=<id> target.',
      );
    }

    return {
      origin: parsed.origin,
      ...(scrimSlug ? { scrimSlug } : {}),
      ...(roomId ? { roomId } : {}),
      ...(rawMap ? { map: sanitizeMapName(rawMap) } : {}),
      ...(rawMode ? { mode: sanitizeGameMode(rawMode) } : {}),
      ...(rawSpectate === '1' || rawSpectate === 'true' ? { spectate: true } : {}),
      ...(rawNetgraph === '1' || rawNetgraph === 'true' ? { netgraph: true } : {}),
      ...(rawPlaytest === '1' || rawPlaytest === 'true' ? { playtest: true } : {}),
      ...(rawBlitzOpen ? { blitzOpen: sanitizeBlitzOpenMode(rawBlitzOpen) } : {}),
    };
  }

  // Reject bare strings with slashes or query chars that aren't valid URLs
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('?') || trimmed.includes('@')) {
    throw new DesktopValidationError(
      `Invalid scrim code or URL "${trimmed}". Pass a bare scrim code (e.g. er33t-scrim-1) or a full https://play.er33t.com/?scrim=... URL.`,
    );
  }

  return {
    origin: safeDefaultOrigin,
    scrimSlug: sanitizeScrimSlug(trimmed),
  };
}

/**
 * Builds a canonicalized, injection-safe DP3 target URL from an allowlisted origin
 * and validated DP3 query options.
 */
export function buildTargetUrl(origin: string, query: LaunchQueryOptions = {}): string {
  const safeOrigin = sanitizeAllowedOrigin(origin);
  const url = new URL('/', safeOrigin);

  if (query.scrim) {
    url.searchParams.set('scrim', sanitizeScrimSlug(query.scrim));
  } else if (query.room) {
    url.searchParams.set('room', sanitizeRoomId(query.room));
  }

  if (query.map) {
    url.searchParams.set('map', sanitizeMapName(query.map));
  }
  if (query.mode) {
    url.searchParams.set('mode', sanitizeGameMode(query.mode));
  }
  if (query.netgraph) {
    url.searchParams.set('netgraph', '1');
  }
  if (query.playtest) {
    url.searchParams.set('playtest', '1');
  }
  if (query.spectate) {
    url.searchParams.set('spectate', '1');
  }
  if (query.practice) {
    url.searchParams.set('practice', '1');
  }
  if (query.armory) {
    url.searchParams.set('armory', '1');
  }
  if (query.blitzOpen) {
    url.searchParams.set('blitzOpen', sanitizeBlitzOpenMode(query.blitzOpen));
  }
  if (query.remasters && query.remasters.length > 0) {
    for (const override of query.remasters) {
      const clean = sanitizeRemasterOverride(`${override.key}=${override.value}`);
      url.searchParams.set(clean.key, clean.value);
    }
  }

  const finalUrl = url.toString();
  assertNoUrlForbiddenChars(finalUrl, 'Target URL');
  if (WHITESPACE_RE.test(finalUrl)) {
    throw new DesktopValidationError('Constructed target URL unexpectedly contained whitespace.');
  }
  return finalUrl;
}

/**
 * Validates a filesystem path intended for Windows desktop CLI arguments, profile dirs,
 * read-only `pball/` directories, or shortcut targets. Rejects control characters,
 * quotes, PowerShell/cmd injection metacharacters, and leading flag hyphens.
 */
export function sanitizeWindowsPath(rawPath: string, label = 'Path'): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new DesktopValidationError(`${label} must not be empty.`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new DesktopValidationError(`${label} contains forbidden control characters.`);
  }
  // Allow parentheses (e.g. "C:\Program Files (x86)\Paintball2\pball") in Windows paths,
  // while strictly blocking quotes, backticks, $, pipes, semicolons, &, redirections, percent expansions, and cmd.exe ^ escapes.
  if (/["'`$&|;<>%^]/.test(trimmed)) {
    throw new DesktopValidationError(`${label} contains forbidden shell metacharacters.`);
  }
  if (trimmed.startsWith('-')) {
    throw new DesktopValidationError(`${label} must not start with "-".`);
  }
  return path.normalize(trimmed);
}

export function sanitizeBrowserExecutablePath(rawPath: string): string {
  const clean = sanitizeWindowsPath(rawPath, 'Browser executable path');
  if (!WINDOWS_EXE_RE.test(clean) && process.platform === 'win32') {
    throw new DesktopValidationError(
      `Browser executable path must end in .exe on Windows: "${clean}".`,
    );
  }
  return clean;
}

export function sanitizeShortcutName(rawName: string): string {
  const trimmed = rawName.trim();
  if (!trimmed || !SAFE_SHORTCUT_NAME_RE.test(trimmed) || trimmed.includes('..')) {
    throw new DesktopValidationError(
      `Invalid shortcut name "${rawName}". Use 1-64 letters, numbers, spaces, dots, underscores, or hyphens.`,
    );
  }
  return trimmed;
}

export function assertSafeBrowserArg(arg: string): string {
  if (!arg || CONTROL_CHAR_RE.test(arg)) {
    throw new DesktopValidationError(`Browser argument contains forbidden control characters: "${arg}".`);
  }
  const isAppUrlArg = arg.startsWith('--app=https://') || arg.startsWith('--app=http://');
  if (isAppUrlArg) {
    if (WHITESPACE_RE.test(arg) || URL_FORBIDDEN_CHARS_RE.test(arg)) {
      throw new DesktopValidationError(`Browser --app URL argument contains forbidden characters: "${arg}".`);
    }
    return arg;
  }
  if (/["'`$&|;<>^]/.test(arg)) {
    throw new DesktopValidationError(`Browser argument contains forbidden shell metacharacters: "${arg}".`);
  }
  return arg;
}

export function sanitizePort(raw: number, label = 'Port'): number {
  if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
    throw new DesktopValidationError(`${label} must be an integer between 1 and 65535.`);
  }
  return raw;
}
