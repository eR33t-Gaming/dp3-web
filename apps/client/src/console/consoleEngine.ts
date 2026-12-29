import {
  CvarRegistry,
  createDefaultCvarRegistry,
  type CvarDef,
  type CvarSetResult,
  type CvarValue,
} from './cvarRegistry.js';
import {
  KNOWN_Q2_KEYS,
  KeybindStore,
  createDefaultKeybindStore,
  normalizeQ2Key,
} from './keybindStore.js';

export const FEATURED_DP2_MAPS = [
  'pbcup',
  'blitz',
  'castle1',
  'shazam33',
  'midnight',
  'midnight2',
  'propaint1',
  'pbcup_sassault',
  'airtime',
  'builtin_speedball',
] as const;

export type FeaturedDp2Map = (typeof FEATURED_DP2_MAPS)[number];

export const VALID_GAME_MODES = [
  'ctf',
  'elim',
  'duel',
  'instagib',
  'koth',
  'tdm',
  'siege',
  'pong',
] as const;
export type ConsoleGameMode = (typeof VALID_GAME_MODES)[number];

export const VALID_CALLVOTE_KINDS = ['map', 'mode', 'preset'] as const;
export type ConsoleCallvoteKind = (typeof VALID_CALLVOTE_KINDS)[number];

export const VALID_SPECTATE_MODES = ['chase', 'free', 'auto', 'none'] as const;
export type ConsoleSpectateMode = (typeof VALID_SPECTATE_MODES)[number];

export const VALID_TEAM_CHOICES = [
  '1',
  '2',
  '3',
  '4',
  'red',
  'blue',
  'yellow',
  'purple',
  'auto',
  'spectate',
  'obs',
] as const;
export type ConsoleTeamChoice = (typeof VALID_TEAM_CHOICES)[number];

export type ConsoleChatScope = 'all' | 'team';

export type ConsoleDropGearKind = 'gun' | 'flag' | 'co2' | 'emptyco2';

export const CALLVOTE_PRESET_VALUES = [
  'q2_plus_arena',
  'dp2_b48',
  'pure_q2',
  'classic_dp2_golden',
  'q2_un_nerfed',
  'dp2_b48_museum',
] as const;

export type ConsoleLogLevel = 'info' | 'cmd' | 'ok' | 'warn' | 'error' | 'system';

export interface ConsoleLogLine {
  id: number;
  timestampMs: number;
  level: ConsoleLogLevel;
  text: string;
}

export interface AutocompleteResult {
  completed: string;
  matches: string[];
  commonPrefix: string;
  tokenIndex: number;
}

export interface ConsoleStatusInfo {
  connected?: boolean;
  roomId?: string | null;
  mapName?: string;
  mapTitle?: string;
  mode?: string;
  players?: number;
  humans?: number;
  bots?: number;
  fps?: number;
  pingMs?: number;
  backend?: string;
  preset?: string;
  scores?: { 1: number; 2: number };
}

export interface Dp2ConsoleBridge {
  switchMap?: (mapName: string, mode?: ConsoleGameMode) => void | Promise<void>;
  setMode?: (mode: ConsoleGameMode) => void | Promise<void>;
  callvote?: (kind: ConsoleCallvoteKind, value: string) => void;
  vote?: (yes: boolean) => void;
  spectate?: (mode?: ConsoleSpectateMode) => void;
  switchTeam?: (team: ConsoleTeamChoice) => string | void;
  setTeam?: (team: ConsoleTeamChoice) => string | void;
  sendChat?: (scope: ConsoleChatScope, text: string) => string | void;
  dropGear?: (kind: ConsoleDropGearKind) => string | void;
  openChatInput?: (scope: ConsoleChatScope) => void;
  disconnect?: () => void;
  toggleMenu?: () => void;
  wipeVisor?: () => void;
  screenshot?: () => void;
  toggleClipRecord?: () => void;
  toggleCleanHud?: () => void;
  startDemoRecord?: (name?: string) => string | void;
  stopDemoRecord?: () => string | void;
  playDemo?: (name?: string) => string | void;
  captureHighlight?: (seconds?: number) => string | void;
  stopDemoPlayback?: () => string | void;
  getMapNames?: () => readonly string[];
  getStatus?: () => ConsoleStatusInfo | string;
  onCvarChange?: (name: string, value: CvarValue) => void;
  onOpenChange?: (open: boolean) => void;
  execCustomCommand?: (cmd: string, args: string[], rawLine: string) => boolean | void;
}

export interface ConsoleEngineOptions {
  cvars?: CvarRegistry;
  keybinds?: KeybindStore;
  bridge?: Dp2ConsoleBridge;
  maxLines?: number;
  maxHistory?: number;
  greeting?: boolean;
  onToggleConsole?: () => void;
}

export type ConsoleLogListener = (line: ConsoleLogLine | null) => void;

interface CommandSpec {
  name: string;
  usage: string;
  description: string;
  run: (args: string[], rawStatement: string) => void;
}

const DEFAULT_MAX_LINES = 512;
const DEFAULT_MAX_HISTORY = 128;
const MAX_EXEC_DEPTH = 4;

/**
 * Splits a multi-statement Q2/DP2 command script into raw unexpanded statement strings
 * (respecting quotes, escapes, and `//` line comments) so `$cvar` expansion happens
 * lazily per statement at execution time (authentic Q2 `Cbuf_Execute` semantics).
 */
export function splitRawStatements(input: string): string[] {
  const out: string[] = [];
  let current = '';
  let inQuotes = false;
  const len = input.length;

  const flush = (): void => {
    if (current.trim().length > 0) {
      out.push(current);
    }
    current = '';
  };

  for (let i = 0; i < len; i++) {
    const ch = input[i];

    if (ch === '\n' || ch === '\r') {
      inQuotes = false;
      flush();
      continue;
    }

    if (!inQuotes && ch === '/' && i + 1 < len && input[i + 1] === '/') {
      flush();
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') i++;
      continue;
    }

    if (ch === '\\' && i + 1 < len) {
      current += ch + input[i + 1];
      i++;
      continue;
    }

    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }

    if (!inQuotes && ch === ';') {
      flush();
      continue;
    }

    current += ch;
  }

  flush();
  return out;
}

/**
 * Authentic Quake 2 / Digital Paint: Paintball 2 command tokenizer.
 *
 * - Splits unquoted `;` and newlines into separate statements.
 * - Preserves `"quoted strings"` (including spaces, `;`, and `//`) and escaped `\"`, `\\`, `\$`.
 * - Strips `//` comments outside quotes to end of line.
 * - Expands `$cvar` and `${cvar}` tokens when `expandCvar` returns a value.
 */
export function tokenizeCommandLine(
  input: string,
  expandCvar?: (name: string) => string | undefined,
): string[][] {
  const statements: string[][] = [];
  let currentStmt: string[] = [];
  let currentTok = '';
  let hasToken = false;
  let inQuotes = false;

  const flushToken = (): void => {
    if (hasToken) {
      currentStmt.push(currentTok);
      currentTok = '';
      hasToken = false;
    }
  };

  const flushStmt = (): void => {
    flushToken();
    if (currentStmt.length > 0) {
      statements.push(currentStmt);
      currentStmt = [];
    }
  };

  const len = input.length;
  for (let i = 0; i < len; i++) {
    const ch = input[i];

    // Newline always ends a statement (even if a quote was left unclosed on that line)
    if (ch === '\n' || ch === '\r') {
      inQuotes = false;
      flushStmt();
      continue;
    }

    // Outside quotes: `//` comments out the rest of the line
    if (!inQuotes && ch === '/' && i + 1 < len && input[i + 1] === '/') {
      flushStmt();
      i += 2;
      while (i < len && input[i] !== '\n' && input[i] !== '\r') i++;
      continue;
    }

    // Escape handling inside quotes (\" \\ \$ \n) or escaped \$ outside quotes
    if (ch === '\\' && i + 1 < len) {
      const next = input[i + 1];
      if (inQuotes && (next === '"' || next === '\\' || next === '$')) {
        currentTok += next;
        hasToken = true;
        i++;
        continue;
      }
      if (inQuotes && next === 'n') {
        currentTok += '\n';
        hasToken = true;
        i++;
        continue;
      }
      if (!inQuotes && (next === '$' || next === ';' || next === '"')) {
        currentTok += next;
        hasToken = true;
        i++;
        continue;
      }
    }

    // Quote toggle
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasToken = true; // Preserve explicit empty string ""
      continue;
    }

    // `$cvar` or `${cvar}` expansion (both unquoted and inside double quotes)
    if (ch === '$' && expandCvar) {
      let varName = '';
      let endIdx = i;
      if (i + 1 < len && input[i + 1] === '{') {
        const closeIdx = input.indexOf('}', i + 2);
        if (closeIdx > i + 2) {
          const candidate = input.slice(i + 2, closeIdx);
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(candidate)) {
            varName = candidate;
            endIdx = closeIdx;
          }
        }
      } else {
        let j = i + 1;
        while (j < len && /[A-Za-z0-9_]/.test(input[j])) j++;
        if (j > i + 1 && /^[A-Za-z_]/.test(input[i + 1])) {
          varName = input.slice(i + 1, j);
          endIdx = j - 1;
        }
      }

      if (varName) {
        const expanded = expandCvar(varName);
        if (expanded !== undefined) {
          currentTok += expanded;
          hasToken = true;
          i = endIdx;
          continue;
        }
      }
    }

    if (!inQuotes) {
      if (ch === ';') {
        flushStmt();
        continue;
      }
      if (ch === ' ' || ch === '\t') {
        flushToken();
        continue;
      }
    }

    currentTok += ch;
    hasToken = true;
  }

  flushStmt();
  return statements;
}

function longestCommonPrefix(items: readonly string[]): string {
  if (items.length === 0) return '';
  let prefix = items[0];
  for (let i = 1; i < items.length; i++) {
    const s = items[i];
    let j = 0;
    const maxLen = Math.min(prefix.length, s.length);
    while (j < maxLen && prefix[j].toLowerCase() === s[j].toLowerCase()) j++;
    prefix = prefix.slice(0, j);
    if (!prefix) return '';
  }
  return prefix;
}

function findLastUnquotedSemicolon(text: string): number {
  let inQuotes = false;
  let lastSemi = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && inQuotes && i + 1 < text.length) {
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes && ch === ';') {
      lastSemi = i;
    }
  }
  return lastSemi;
}

function getEnumOptionsFromDef(def: CvarDef | undefined): readonly string[] | null {
  if (!def || !Array.isArray(def.values)) return null;
  return def.values;
}

function formatCvarSetError(result: CvarSetResult, name: string): string {
  return result.error ?? `Invalid value for "${name}".`;
}

/**
 * Quake 2 / DP2 Console Engine: command parser, execution, ring-buffered scrollback,
 * command history with draft preservation, and context-aware Tab-autocomplete.
 */
export class ConsoleEngine {
  readonly cvars: CvarRegistry;
  readonly keybinds: KeybindStore;
  private bridge: Dp2ConsoleBridge;
  private readonly onToggleConsole?: () => void;

  // Ring-buffered scrollback (O(1) push, zero Array.shift!)
  private readonly maxLines: number;
  private readonly lineRing: (ConsoleLogLine | undefined)[];
  private lineHead = 0;
  private lineCount = 0;
  private nextLineId = 1;

  // Command history with live unsent draft preservation
  private readonly maxHistory: number;
  private readonly history: string[] = [];
  private historyCursor = -1; // -1 = editing live draft
  private liveDraft = '';

  private readonly commands = new Map<string, CommandSpec>();
  private readonly logListeners = new Set<ConsoleLogListener>();
  private execDepth = 0;

  constructor(options: ConsoleEngineOptions = {}) {
    this.cvars = options.cvars ?? createDefaultCvarRegistry();
    this.keybinds = options.keybinds ?? createDefaultKeybindStore();
    this.bridge = options.bridge ?? {};
    this.onToggleConsole = options.onToggleConsole;
    this.maxLines = Math.max(16, Math.floor(options.maxLines ?? DEFAULT_MAX_LINES));
    this.maxHistory = Math.max(8, Math.floor(options.maxHistory ?? DEFAULT_MAX_HISTORY));
    this.lineRing = new Array<ConsoleLogLine | undefined>(this.maxLines);

    this.registerBuiltInCommands();

    if (options.greeting !== false) {
      this.log(
        'DP3: Repainted — Quake 2 / DP2 Console ready. Type "help", "cmdlist", or "cvarlist". [TAB] autocompletes.',
        'system',
      );
    }
  }

  setBridge(bridge: Dp2ConsoleBridge): void {
    this.bridge = bridge;
  }

  getMaxLines(): number {
    return this.maxLines;
  }

  getLineCount(): number {
    return this.lineCount;
  }

  /** Returns scrollback lines ordered oldest -> newest. */
  getLines(): ConsoleLogLine[] {
    const out = new Array<ConsoleLogLine>(this.lineCount);
    for (let i = 0; i < this.lineCount; i++) {
      out[i] = this.lineRing[(this.lineHead + i) % this.maxLines]!;
    }
    return out;
  }

  getHistory(): readonly string[] {
    return this.history;
  }

  getCommandNames(): string[] {
    return Array.from(this.commands.keys()).sort();
  }

  onLog(listener: ConsoleLogListener): () => void {
    this.logListeners.add(listener);
    return () => {
      this.logListeners.delete(listener);
    };
  }

  log(text: string, level: ConsoleLogLevel = 'info'): ConsoleLogLine {
    const line: ConsoleLogLine = {
      id: this.nextLineId++,
      timestampMs: Date.now(),
      level,
      text,
    };

    const writeIdx = (this.lineHead + this.lineCount) % this.maxLines;
    this.lineRing[writeIdx] = line;
    if (this.lineCount < this.maxLines) {
      this.lineCount++;
    } else {
      this.lineHead = (this.lineHead + 1) % this.maxLines;
    }

    for (const cb of this.logListeners) {
      cb(line);
    }
    return line;
  }

  clear(): void {
    this.lineRing.fill(undefined);
    this.lineHead = 0;
    this.lineCount = 0;
    for (const cb of this.logListeners) {
      cb(null);
    }
  }

  private pushHistory(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (this.history.length > 0 && this.history[this.history.length - 1] === trimmed) {
      this.historyCursor = -1;
      this.liveDraft = '';
      return;
    }
    this.history.push(trimmed);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
    this.historyCursor = -1;
    this.liveDraft = '';
  }

  /** Steps backward (older) in command history while preserving the live unsent draft. */
  historyUp(currentInput: string): string {
    if (this.history.length === 0) return currentInput;
    if (this.historyCursor === -1) {
      this.liveDraft = currentInput;
      this.historyCursor = this.history.length - 1;
    } else if (this.historyCursor > 0) {
      this.historyCursor--;
    }
    return this.history[this.historyCursor];
  }

  /** Steps forward (newer) in command history and restores the saved live draft at bottom. */
  historyDown(): string {
    if (this.historyCursor === -1) return this.liveDraft;
    if (this.historyCursor < this.history.length - 1) {
      this.historyCursor++;
      return this.history[this.historyCursor];
    }
    this.historyCursor = -1;
    return this.liveDraft;
  }

  resetHistoryCursor(): void {
    this.historyCursor = -1;
    this.liveDraft = '';
  }

  /**
   * Executes a single command line or multi-statement script (`;` / newlines).
   * Returns the number of statements executed.
   */
  execute(
    rawInput: string,
    options: { echoCommand?: boolean; recordHistory?: boolean } = {},
  ): number {
    const echoCommand = options.echoCommand ?? true;
    const recordHistory = options.recordHistory ?? true;
    const trimmed = rawInput.trim();
    if (!trimmed) return 0;

    if (echoCommand) {
      this.log(`] ${trimmed}`, 'cmd');
    }
    if (recordHistory) {
      this.pushHistory(trimmed);
    }

    const expandCvar = (varName: string): string | undefined => {
      if (!this.cvars.has(varName)) return undefined;
      return String(this.cvars.get(varName));
    };

    const rawStatements = splitRawStatements(rawInput);
    let executed = 0;
    for (let i = 0; i < rawStatements.length; i++) {
      const tokenized = tokenizeCommandLine(rawStatements[i], expandCvar);
      for (let j = 0; j < tokenized.length; j++) {
        const tokens = tokenized[j];
        if (tokens.length === 0) continue;
        this.executeStatement(tokens, trimmed);
        executed++;
      }
    }

    return executed;
  }

  private executeStatement(tokens: string[], rawInput: string): void {
    const rawCmd = tokens[0];
    const cmd = rawCmd.toLowerCase();
    const args = tokens.slice(1);

    const spec = this.commands.get(cmd);
    if (spec) {
      spec.run(args, rawInput);
      return;
    }

    // Direct Quake 2 `<cvar> [value]` shorthand
    if (this.cvars.has(cmd)) {
      if (args.length === 0) {
        this.printCvarInfo(cmd);
      } else {
        this.applyCvarSet(cmd, args.join(' '), false);
      }
      return;
    }

    // Optional host custom command fallback
    if (this.bridge.execCustomCommand?.(cmd, args, rawInput) === true) {
      return;
    }

    this.log(`Unknown command "${rawCmd}". Type "help" or "cmdlist".`, 'error');
  }

  private getAvailableMaps(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (let i = 0; i < FEATURED_DP2_MAPS.length; i++) {
      const m = FEATURED_DP2_MAPS[i];
      if (!seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
    }
    const extra = this.bridge.getMapNames?.();
    if (extra) {
      for (let i = 0; i < extra.length; i++) {
        const m = extra[i].trim().toLowerCase();
        if (m && !seen.has(m)) {
          seen.add(m);
          out.push(m);
        }
      }
    }
    return out;
  }

  private printCvarInfo(name: string): void {
    const def = this.cvars.getDef(name);
    const val = this.cvars.get(name);
    if (!def) {
      this.log(`Unknown cvar "${name}".`, 'error');
      return;
    }
    const desc = def.description ? ` — ${def.description}` : '';
    const archTag = def.archive ? ' [A]' : '';
    this.log(
      `"${def.name}" is "${String(val)}" (default: "${String(def.defaultValue)}")${archTag}${desc}`,
      'info',
    );
  }

  private applyCvarSet(name: string, rawValue: string, archive: boolean): void {
    if (!this.cvars.has(name)) {
      this.log(`Unknown cvar "${name}". Use "cvarlist" to list valid cvars.`, 'error');
      return;
    }
    const res = this.cvars.set(name, rawValue, { archive });
    if (!res.ok) {
      this.log(formatCvarSetError(res, name), 'error');
      return;
    }
    const def = this.cvars.getDef(name);
    const canonical = def?.name ?? name.toLowerCase();
    const tags: string[] = [];
    if (res.clamped) tags.push('clamped');
    if (archive || res.archived) tags.push('archived');
    const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : '';
    this.log(`${canonical} = "${String(res.value)}"${suffix}`, 'ok');
  }

  private registerCommand(spec: CommandSpec): void {
    this.commands.set(spec.name.toLowerCase(), spec);
  }

  private registerBuiltInCommands(): void {
    this.registerCommand({
      name: 'help',
      usage: 'help [command|cvar]',
      description: 'Show console usage or details for a command/cvar.',
      run: (args) => {
        if (args.length > 0) {
          const target = args[0].toLowerCase();
          const cmd = this.commands.get(target);
          if (cmd) {
            this.log(`${cmd.usage} — ${cmd.description}`, 'info');
            return;
          }
          if (this.cvars.has(target)) {
            this.printCvarInfo(target);
            return;
          }
          this.log(`No help entry found for "${args[0]}".`, 'warn');
          return;
        }
        this.log(
          'Commands: set, seta, toggle, reset, map, mode, callvote, vote, spectate, team, join, say, say_team, dropgun, dropflag, dropco2, emptyco2, record, stop, playdemo, highlight, bind, unbind, unbindall, bindlist, cvarlist, cmdlist, status, echo, exec, clear, disconnect',
          'system',
        );
        this.log(
          'Tips: Type any cvar name to inspect or "<cvar> <val>" to set. Chain commands with ";". Press [TAB] to autocomplete, [↑/↓] for history.',
          'info',
        );
      },
    });

    this.registerCommand({
      name: 'clear',
      usage: 'clear',
      description: 'Clear console scrollback.',
      run: () => {
        this.clear();
      },
    });

    this.registerCommand({
      name: 'echo',
      usage: 'echo <message...>',
      description: 'Print a message to the console (supports $cvar expansion).',
      run: (args) => {
        this.log(args.join(' '), 'info');
      },
    });

    this.registerCommand({
      name: 'set',
      usage: 'set <cvar> <value>',
      description: 'Set a cvar for the current session.',
      run: (args) => {
        if (args.length === 0) {
          this.log('Usage: set <cvar> <value>', 'warn');
          return;
        }
        if (args.length === 1) {
          this.printCvarInfo(args[0]);
          return;
        }
        this.applyCvarSet(args[0], args.slice(1).join(' '), false);
      },
    });

    this.registerCommand({
      name: 'seta',
      usage: 'seta <cvar> <value>',
      description: 'Set and archive (persist) a cvar.',
      run: (args) => {
        if (args.length < 2) {
          this.log('Usage: seta <cvar> <value>', 'warn');
          return;
        }
        this.applyCvarSet(args[0], args.slice(1).join(' '), true);
      },
    });

    this.registerCommand({
      name: 'toggle',
      usage: 'toggle <cvar> [val1 val2 ...]',
      description: 'Toggle a boolean cvar or cycle through listed values.',
      run: (args) => {
        if (args.length === 0) {
          this.log('Usage: toggle <cvar> [val1 val2 ...]', 'warn');
          return;
        }
        const name = args[0];
        if (!this.cvars.has(name)) {
          this.log(`Unknown cvar "${name}".`, 'error');
          return;
        }
        const cycleValues = args.length > 1 ? args.slice(1) : undefined;
        const res = this.cvars.toggle(name, cycleValues);
        if (!res.ok) {
          this.log(formatCvarSetError(res, name), 'error');
          return;
        }
        const canonical = this.cvars.getDef(name)?.name ?? name.toLowerCase();
        this.log(`${canonical} = "${String(res.value)}"`, 'ok');
      },
    });

    this.registerCommand({
      name: 'reset',
      usage: 'reset <cvar|all>',
      description: 'Reset a cvar (or all cvars) back to default values.',
      run: (args) => {
        if (args.length === 0) {
          this.log('Usage: reset <cvar|all>', 'warn');
          return;
        }
        const target = args[0].toLowerCase();
        if (target === 'all') {
          this.cvars.resetAll();
          this.log('All cvars reset to defaults.', 'ok');
          return;
        }
        if (!this.cvars.has(target)) {
          this.log(`Unknown cvar "${args[0]}".`, 'error');
          return;
        }
        this.cvars.reset(target);
        const def = this.cvars.getDef(target);
        this.log(`${def?.name ?? target} reset to "${String(this.cvars.get(target))}"`, 'ok');
      },
    });

    this.registerCommand({
      name: 'status',
      usage: 'status',
      description: 'Print live server, map, mode, FPS, and client cvar summary.',
      run: () => {
        const info = this.bridge.getStatus?.();
        if (typeof info === 'string') {
          this.log(info, 'system');
        } else if (info) {
          const mapStr = info.mapName ?? 'none';
          const modeStr = (info.mode ?? 'ctf').toUpperCase();
          const roomStr = info.roomId ?? 'lobby';
          const popStr =
            typeof info.humans === 'number' && typeof info.bots === 'number'
              ? `${info.humans}H/${info.bots}B`
              : typeof info.players === 'number'
                ? `${info.players} players`
                : 'offline';
          const fpsStr = typeof info.fps === 'number' ? `${Math.round(info.fps)} FPS` : '-- FPS';
          const pingStr = typeof info.pingMs === 'number' ? `${Math.round(info.pingMs)}ms` : '--ms';
          const scoreStr = info.scores ? ` | score ${info.scores[1]}-${info.scores[2]}` : '';
          this.log(
            `status: room=${roomStr} map=${mapStr} mode=${modeStr} pop=${popStr} ${fpsStr} ping=${pingStr}${scoreStr}`,
            'system',
          );
        } else {
          this.log('status: local console active (no live server bridge bound)', 'system');
        }
        this.log(
          `client: name="${this.cvars.getString('name')}" fov=${this.cvars.getNumber('fov')} sens=${this.cvars.getNumber('sensitivity')} preset=${this.cvars.getString('r_preset')} feel=${this.cvars.getString('cl_camera_feel')}`,
          'info',
        );
      },
    });

    this.registerCommand({
      name: 'map',
      usage: 'map <mapname> [ctf|elim|duel|instagib]',
      description: 'Switch the current server to a DP2 map.',
      run: (args) => {
        if (args.length === 0) {
          this.log(`Usage: map <name> [mode]. Featured: ${this.getAvailableMaps().join(', ')}`, 'warn');
          return;
        }
        const mapName = args[0].toLowerCase();
        let mode: ConsoleGameMode | undefined;
        if (args[1]) {
          const cand = args[1].toLowerCase();
          if ((VALID_GAME_MODES as readonly string[]).includes(cand)) {
            mode = cand as ConsoleGameMode;
          } else {
            this.log(`Invalid mode "${args[1]}". Valid: ${VALID_GAME_MODES.join(', ')}`, 'error');
            return;
          }
        }
        if (this.bridge.switchMap) {
          void this.bridge.switchMap(mapName, mode);
          this.log(`Switching map to "${mapName}"${mode ? ` (${mode.toUpperCase()})` : ''}...`, 'ok');
        } else {
          this.log(`Map switch requested: "${mapName}" (no live server bridge).`, 'warn');
        }
      },
    });

    this.registerCommand({
      name: 'mode',
      usage: 'mode <ctf|elim|duel|instagib>',
      description: 'Switch the active match game mode.',
      run: (args) => {
        const raw = args[0]?.toLowerCase();
        if (!raw || !(VALID_GAME_MODES as readonly string[]).includes(raw)) {
          this.log(`Usage: mode <${VALID_GAME_MODES.join('|')}>`, 'warn');
          return;
        }
        const mode = raw as ConsoleGameMode;
        if (this.bridge.setMode) {
          void this.bridge.setMode(mode);
          this.log(`Mode switched to ${mode.toUpperCase()}.`, 'ok');
        } else {
          this.log(`Mode "${mode}" requested (no live server bridge).`, 'warn');
        }
      },
    });

    this.registerCommand({
      name: 'callvote',
      usage: 'callvote <map|mode|preset> <value>',
      description: 'Start a live match vote for map, mode, or physics/ruleset preset.',
      run: (args) => {
        const kindRaw = args[0]?.toLowerCase();
        const value = args.slice(1).join(' ').trim();
        if (!kindRaw || !(VALID_CALLVOTE_KINDS as readonly string[]).includes(kindRaw) || !value) {
          this.log(`Usage: callvote <${VALID_CALLVOTE_KINDS.join('|')}> <value>`, 'warn');
          return;
        }
        const kind = kindRaw as ConsoleCallvoteKind;
        if (this.bridge.callvote) {
          this.bridge.callvote(kind, value);
          this.log(`Called vote: ${kind} ${value}`, 'ok');
        } else {
          this.log(`callvote ${kind} ${value} (no live server bridge).`, 'warn');
        }
      },
    });

    this.registerCommand({
      name: 'vote',
      usage: 'vote <yes|no>',
      description: 'Cast your vote on an active callvote.',
      run: (args) => {
        const raw = args[0]?.toLowerCase();
        if (raw === 'yes' || raw === 'y' || raw === '1' || raw === 'true') {
          this.bridge.vote?.(true);
          this.log('Voted YES.', 'ok');
          return;
        }
        if (raw === 'no' || raw === 'n' || raw === '0' || raw === 'false') {
          this.bridge.vote?.(false);
          this.log('Voted NO.', 'ok');
          return;
        }
        this.log('Usage: vote <yes|no>', 'warn');
      },
    });

    this.registerCommand({
      name: 'spectate',
      usage: 'spectate [chase|free|none]',
      description: 'Enter or switch spectator camera mode.',
      run: (args) => {
        const raw = (args[0] ?? 'chase').toLowerCase();
        if (!(VALID_SPECTATE_MODES as readonly string[]).includes(raw)) {
          this.log(`Usage: spectate [${VALID_SPECTATE_MODES.join('|')}]`, 'warn');
          return;
        }
        const mode = raw as ConsoleSpectateMode;
        this.bridge.spectate?.(mode);
        this.log(`Spectate mode -> ${mode}.`, 'ok');
      },
    });

    const parseTeamChoice = (rawArg: string): ConsoleTeamChoice | null => {
      const low = rawArg.trim().toLowerCase();
      if (
        low === '1' ||
        low === '2' ||
        low === '3' ||
        low === '4' ||
        low === 'red' ||
        low === 'blue' ||
        low === 'yellow' ||
        low === 'purple' ||
        low === 'auto' ||
        low === 'spectate' ||
        low === 'obs'
      ) {
        return low;
      }
      if (low === 'r') return 'red';
      if (low === 'b') return 'blue';
      if (low === 'y') return 'yellow';
      if (low === 'p') return 'purple';
      if (low === 'switch' || low === 'swap') return 'auto';
      if (low === 'spec' || low === 'observer') return 'spectate';
      return null;
    };

    const runTeamChoice = (choice: ConsoleTeamChoice): void => {
      const handler = this.bridge.setTeam ?? this.bridge.switchTeam;
      if (handler) {
        const msg = handler(choice);
        this.log(
          typeof msg === 'string' && msg.trim().length > 0
            ? msg
            : `Team switch requested -> ${choice}.`,
          'ok',
        );
        return;
      }
      if ((choice === 'spectate' || choice === 'obs') && this.bridge.spectate) {
        this.bridge.spectate('chase');
        this.log(`Spectate mode -> chase (${choice}).`, 'ok');
        return;
      }
      this.log(`Team switch requested -> ${choice}.`, 'ok');
    };

    this.registerCommand({
      name: 'team',
      usage: 'team <1|2|3|4|red|blue|yellow|purple|auto|obs|spectate>',
      description: 'Switch team (1-4, color name, auto, or obs/spectate).',
      run: (args) => {
        const choice = parseTeamChoice(args[0] ?? 'auto');
        if (!choice) {
          this.log('Usage: team <1|2|3|4|red|blue|yellow|purple|auto|obs|spectate>', 'warn');
          return;
        }
        runTeamChoice(choice);
      },
    });

    this.registerCommand({
      name: 'join',
      usage: 'join <red|blue|yellow|purple|1|2|3|4|auto|obs|spectate>',
      description: 'Join a DP2 team by color/slot, auto-assign, or enter observer mode.',
      run: (args) => {
        if (args.length === 0) {
          this.log('Usage: join <red|blue|yellow|purple|1|2|3|4|auto|obs|spectate>', 'warn');
          return;
        }
        const choice = parseTeamChoice(args[0]);
        if (!choice) {
          this.log('Usage: join <red|blue|yellow|purple|1|2|3|4|auto|obs|spectate>', 'warn');
          return;
        }
        runTeamChoice(choice);
      },
    });

    // Classic DP2 text chat commands (`say` = all, `say_team` = team)
    const runChatCommand = (scope: ConsoleChatScope, args: string[], cmdName: string): void => {
      const text = args.join(' ').trim();
      if (!text) {
        this.log(`Usage: ${cmdName} <message>`, 'warn');
        return;
      }
      if (this.bridge.sendChat) {
        const msg = this.bridge.sendChat(scope, text);
        this.log(
          typeof msg === 'string' && msg.trim().length > 0
            ? msg
            : `${scope === 'team' ? '[TEAM]' : '[ALL]'} ${text}`,
          'ok',
        );
      } else {
        this.log(`${cmdName} requested (no live chat bridge).`, 'warn');
      }
    };

    this.registerCommand({
      name: 'say',
      usage: 'say <message...>',
      description: 'Send a public text chat message to all players in the room.',
      run: (args) => runChatCommand('all', args, 'say'),
    });

    this.registerCommand({
      name: 'say_team',
      usage: 'say_team <message...>',
      description: 'Send a team-only text chat message to your teammates.',
      run: (args) => runChatCommand('team', args, 'say_team'),
    });

    // Authentic DP2 gear-drop commands (`dropgun`, `dropflag`, `dropco2`, `emptyco2`)
    const runDropGear = (kind: ConsoleDropGearKind, defaultOk: string): void => {
      if (this.bridge.dropGear) {
        const msg = this.bridge.dropGear(kind);
        this.log(
          typeof msg === 'string' && msg.trim().length > 0 ? msg : defaultOk,
          'ok',
        );
      } else {
        this.log(`dropGear("${kind}") requested (no live server bridge).`, 'warn');
      }
    };

    this.registerCommand({
      name: 'dropgun',
      usage: 'dropgun',
      description: 'Drop your current paintball marker for a teammate.',
      run: () => runDropGear('gun', 'Dropped paintball marker.'),
    });

    this.registerCommand({
      name: 'dropflag',
      usage: 'dropflag',
      description: 'Drop the carried CTF flag.',
      run: () => runDropGear('flag', 'Dropped carried flag.'),
    });

    this.registerCommand({
      name: 'dropco2',
      usage: 'dropco2',
      description: 'Drop a spare CO2 air tank.',
      run: () => runDropGear('co2', 'Dropped CO2 tank.'),
    });

    this.registerCommand({
      name: 'emptyco2',
      usage: 'emptyco2',
      description: 'Discard/vent an empty CO2 tank to swap to a spare tank.',
      run: () => runDropGear('emptyco2', 'Discarded empty CO2 tank.'),
    });

    this.registerCommand({
      name: 'bind',
      usage: 'bind <key> [command]',
      description: 'Bind a key to a command string, or inspect its current binding.',
      run: (args) => {
        if (args.length === 0) {
          this.log('Usage: bind <key> [command]', 'warn');
          return;
        }
        const key = normalizeQ2Key(args[0]);
        if (!key) {
          this.log(`Unknown key "${args[0]}".`, 'error');
          return;
        }
        if (args.length === 1) {
          const existing = this.keybinds.getBinding(key);
          this.log(
            existing ? `"${key}" = "${existing}"` : `"${key}" is not bound.`,
            'info',
          );
          return;
        }
        const cmdStr = args.slice(1).join(' ');
        this.keybinds.bind(key, cmdStr);
        this.log(`bind "${key}" "${cmdStr}"`, 'ok');
      },
    });

    this.registerCommand({
      name: 'unbind',
      usage: 'unbind <key>',
      description: 'Remove the binding from a key.',
      run: (args) => {
        if (args.length === 0) {
          this.log('Usage: unbind <key>', 'warn');
          return;
        }
        const key = normalizeQ2Key(args[0]);
        if (!key) {
          this.log(`Unknown key "${args[0]}".`, 'error');
          return;
        }
        const removed = this.keybinds.unbind(key);
        this.log(removed ? `Unbound "${key}".` : `"${key}" was not bound.`, removed ? 'ok' : 'warn');
      },
    });

    this.registerCommand({
      name: 'unbindall',
      usage: 'unbindall',
      description: 'Unbind all keys while keeping ~ (console) and Escape (menu) safe.',
      run: () => {
        this.keybinds.unbindAll(true);
        this.log('All keys unbound (safe defaults restored: ~ = toggleconsole, escape = togglemenu).', 'warn');
      },
    });

    this.registerCommand({
      name: 'bindlist',
      usage: 'bindlist [prefix]',
      description: 'List all active key bindings.',
      run: (args) => {
        const prefix = args[0]?.toLowerCase() ?? '';
        const list = this.keybinds.listBindings();
        let shown = 0;
        for (let i = 0; i < list.length; i++) {
          const entry = list[i];
          if (prefix && !entry.key.toLowerCase().startsWith(prefix) && !entry.command.toLowerCase().includes(prefix)) {
            continue;
          }
          this.log(`  ${entry.key.padEnd(11)} "${entry.command}"`, 'info');
          shown++;
        }
        this.log(`${shown} binding${shown === 1 ? '' : 's'} listed.`, 'system');
      },
    });

    this.registerCommand({
      name: 'cvarlist',
      usage: 'cvarlist [prefix]',
      description: 'List all registered cvars (optionally filtered by prefix).',
      run: (args) => {
        const prefix = args[0] ?? '';
        const entries = this.cvars.list(prefix || undefined);
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          const flag = e.archived ? 'A' : ' ';
          this.log(` ${flag} ${e.name.padEnd(22)} "${String(e.value)}"`, 'info');
        }
        this.log(`${entries.length} cvar${entries.length === 1 ? '' : 's'} listed.`, 'system');
      },
    });

    this.registerCommand({
      name: 'cmdlist',
      usage: 'cmdlist [prefix]',
      description: 'List all registered console commands.',
      run: (args) => {
        const prefix = args[0]?.toLowerCase() ?? '';
        const names = this.getCommandNames();
        let shown = 0;
        for (let i = 0; i < names.length; i++) {
          const n = names[i];
          if (prefix && !n.startsWith(prefix)) continue;
          const spec = this.commands.get(n)!;
          this.log(`  ${spec.name.padEnd(14)} ${spec.description}`, 'info');
          shown++;
        }
        this.log(`${shown} command${shown === 1 ? '' : 's'} listed.`, 'system');
      },
    });

    this.registerCommand({
      name: 'exec',
      usage: 'exec <autoexec|script_text>',
      description: 'Execute autoexec archive or inline Q2/DP2 config script.',
      run: (args) => {
        if (args.length === 0) {
          this.log('Usage: exec <autoexec | "cmd1; cmd2">', 'warn');
          return;
        }
        if (this.execDepth >= MAX_EXEC_DEPTH) {
          this.log('exec recursion limit reached — aborting.', 'error');
          return;
        }
        const payload = args.join(' ').trim();
        const lower = payload.toLowerCase();
        const script =
          lower === 'autoexec' || lower === 'autoexec.cfg'
            ? `${this.cvars.exportAutoexec()}\n${this.keybinds.exportConfig()}`
            : payload;

        this.execDepth++;
        try {
          const count = this.execute(script, { echoCommand: false, recordHistory: false });
          this.log(`Executed ${count} statement${count === 1 ? '' : 's'}.`, 'ok');
        } finally {
          this.execDepth--;
        }
      },
    });

    this.registerCommand({
      name: 'disconnect',
      usage: 'disconnect',
      description: 'Disconnect from the current server and return to lobby.',
      run: () => {
        if (this.bridge.disconnect) {
          this.bridge.disconnect();
          this.log('Disconnected from server.', 'warn');
        } else {
          this.log('disconnect requested (no live server bridge).', 'warn');
        }
      },
    });

    // Authentic DP2 demo recording, playback & instant highlight commands (Lane L)
    this.registerCommand({
      name: 'record',
      usage: 'record [name]',
      description: 'Start recording a .dp3demo match replay.',
      run: (args) => {
        const name = args.length > 0 ? args.join(' ').trim() || undefined : undefined;
        if (this.bridge.startDemoRecord) {
          const msg = this.bridge.startDemoRecord(name);
          this.log(
            typeof msg === 'string' && msg.trim().length > 0
              ? msg
              : name
                ? `Recording demo "${name}"...`
                : 'Recording demo...',
            'ok',
          );
        } else {
          this.log('record requested (no replay studio bridge).', 'warn');
        }
      },
    });

    this.registerCommand({
      name: 'stop',
      usage: 'stop',
      description: 'Stop active demo recording or demo playback.',
      run: () => {
        if (!this.bridge.stopDemoRecord && !this.bridge.stopDemoPlayback) {
          this.log('stop requested (no replay studio bridge).', 'warn');
          return;
        }
        const recMsg = this.bridge.stopDemoRecord?.();
        const playMsg = this.bridge.stopDemoPlayback?.();
        let logged = false;
        if (typeof recMsg === 'string' && recMsg.trim().length > 0) {
          this.log(recMsg, 'ok');
          logged = true;
        }
        if (typeof playMsg === 'string' && playMsg.trim().length > 0) {
          this.log(playMsg, 'ok');
          logged = true;
        }
        if (!logged) {
          this.log('Stopped active demo recording/playback.', 'ok');
        }
      },
    });

    this.registerCommand({
      name: 'playdemo',
      usage: 'playdemo [name]',
      description: 'Play back the latest recorded/highlighted .dp3demo or open demo picker.',
      run: (args) => {
        const name = args.length > 0 ? args.join(' ').trim() || undefined : undefined;
        if (this.bridge.playDemo) {
          const msg = this.bridge.playDemo(name);
          this.log(
            typeof msg === 'string' && msg.trim().length > 0
              ? msg
              : name
                ? `Playing demo "${name}"...`
                : 'Starting demo playback...',
            'ok',
          );
        } else {
          this.log('playdemo requested (no replay studio bridge).', 'warn');
        }
      },
    });

    this.registerCommand({
      name: 'highlight',
      usage: 'highlight [seconds]',
      description: 'Capture an instant rolling .dp3demo highlight (1..20s, default 15s).',
      run: (args) => {
        let sec = 15;
        if (args.length > 0) {
          const parsed = Number(args[0]);
          if (!Number.isFinite(parsed)) {
            this.log('Usage: highlight [seconds (1..20)]', 'warn');
            return;
          }
          sec = Math.max(1, Math.min(20, parsed));
        }
        if (this.bridge.captureHighlight) {
          const msg = this.bridge.captureHighlight(sec);
          this.log(
            typeof msg === 'string' && msg.trim().length > 0
              ? msg
              : `Captured ${sec}s instant highlight (.dp3demo).`,
            'ok',
          );
        } else {
          this.log(`highlight (${sec}s) requested (no replay studio bridge).`, 'warn');
        }
      },
    });

    // Action helper commands bound in DEFAULT_KEYBINDS
    this.registerCommand({
      name: 'wipevisor',
      usage: 'wipevisor',
      description: 'Trigger thermal goggle visor wipe.',
      run: () => {
        this.bridge.wipeVisor?.();
      },
    });
    this.registerCommand({
      name: 'screenshot',
      usage: 'screenshot',
      description: 'Capture a same-rAF WebGPU PNG snapshot.',
      run: () => {
        this.bridge.screenshot?.();
      },
    });
    this.registerCommand({
      name: 'clip_record',
      usage: 'clip_record',
      description: 'Toggle 60fps Discord-sized WebM highlight recording.',
      run: () => {
        this.bridge.toggleClipRecord?.();
      },
    });
    this.registerCommand({
      name: 'toggle_cleanhud',
      usage: 'toggle_cleanhud',
      description: 'Toggle HUD-free cinematic screenshot mode.',
      run: () => {
        this.bridge.toggleCleanHud?.();
      },
    });
    this.registerCommand({
      name: 'togglemenu',
      usage: 'togglemenu',
      description: 'Toggle the match lobby/menu overlay.',
      run: () => {
        this.bridge.toggleMenu?.();
      },
    });
    this.registerCommand({
      name: 'messagemode',
      usage: 'messagemode',
      description: 'Open public [Y] All-chat input prompt.',
      run: () => {
        this.bridge.openChatInput?.('all');
      },
    });
    this.registerCommand({
      name: 'messagemode2',
      usage: 'messagemode2',
      description: 'Open team-only [U] Team-chat input prompt.',
      run: () => {
        this.bridge.openChatInput?.('team');
      },
    });
    this.registerCommand({
      name: 'toggleconsole',
      usage: 'toggleconsole',
      description: 'Toggle the drop-down Q2/DP2 console.',
      run: () => {
        this.onToggleConsole?.();
      },
    });
  }

  /**
   * Smart Tab-autocomplete across commands, cvars, enum values, Q2 key names,
   * modes, callvote kinds, and all 10 featured DP2 maps (+ live bridge maps).
   */
  autocomplete(input: string): AutocompleteResult {
    const lastSemi = findLastUnquotedSemicolon(input);
    const prefixBeforeSegment = lastSemi >= 0 ? input.slice(0, lastSemi + 1) : '';
    const rawSegment = lastSemi >= 0 ? input.slice(lastSemi + 1) : input;
    const leadingWsMatch = rawSegment.match(/^\s*/);
    const leadingWs = leadingWsMatch ? leadingWsMatch[0] : '';
    const segment = rawSegment.slice(leadingWs.length);

    const endsWithSpace = /\s$/.test(segment);
    const parsedStmts = tokenizeCommandLine(segment);
    const tokens = parsedStmts.length > 0 ? parsedStmts[0] : [];

    const tokenIndex = endsWithSpace ? tokens.length : Math.max(0, tokens.length - 1);
    const partial = endsWithSpace ? '' : (tokens[tokenIndex] ?? '');
    const partialLower = partial.toLowerCase();

    let candidates: string[] = [];

    if (tokenIndex === 0) {
      const merged = new Set<string>();
      for (const name of this.commands.keys()) merged.add(name);
      for (const name of this.cvars.names()) merged.add(name);
      candidates = Array.from(merged);
    } else {
      const cmd = tokens[0].toLowerCase();
      if (tokenIndex === 1) {
        if (cmd === 'set' || cmd === 'seta' || cmd === 'toggle' || cmd === 'cvarlist') {
          candidates = this.cvars.names();
        } else if (cmd === 'reset') {
          candidates = ['all', ...this.cvars.names()];
        } else if (cmd === 'help') {
          candidates = [...this.getCommandNames(), ...this.cvars.names()];
        } else if (cmd === 'cmdlist') {
          candidates = this.getCommandNames();
        } else if (cmd === 'map') {
          candidates = this.getAvailableMaps();
        } else if (cmd === 'mode') {
          candidates = [...VALID_GAME_MODES];
        } else if (cmd === 'callvote') {
          candidates = [...VALID_CALLVOTE_KINDS];
        } else if (cmd === 'vote') {
          candidates = ['yes', 'no'];
        } else if (cmd === 'spectate') {
          candidates = [...VALID_SPECTATE_MODES];
        } else if (cmd === 'team' || cmd === 'join') {
          candidates = [...VALID_TEAM_CHOICES];
        } else if (cmd === 'bind' || cmd === 'unbind') {
          candidates = [...KNOWN_Q2_KEYS];
        } else if (cmd === 'exec') {
          candidates = ['autoexec'];
        } else if (cmd === 'highlight') {
          candidates = ['5', '10', '15', '20'];
        } else if (this.cvars.has(cmd)) {
          candidates = this.getCvarValueCandidates(cmd);
        }
      } else if (tokenIndex >= 2) {
        if (cmd === 'set' || cmd === 'seta' || cmd === 'toggle') {
          candidates = this.getCvarValueCandidates(tokens[1]);
        } else if (cmd === 'map' && tokenIndex === 2) {
          candidates = [...VALID_GAME_MODES];
        } else if (cmd === 'callvote' && tokenIndex === 2) {
          const kind = tokens[1].toLowerCase();
          if (kind === 'map') candidates = this.getAvailableMaps();
          else if (kind === 'mode') candidates = [...VALID_GAME_MODES];
          else if (kind === 'preset') candidates = [...CALLVOTE_PRESET_VALUES];
        }
      }
    }

    const uniqueMatches = Array.from(
      new Set(candidates.filter((c) => c.toLowerCase().startsWith(partialLower))),
    ).sort((a, b) => a.localeCompare(b));

    if (uniqueMatches.length === 0) {
      return {
        completed: input,
        matches: [],
        commonPrefix: partial,
        tokenIndex,
      };
    }

    const commonPrefix = longestCommonPrefix(uniqueMatches);
    const replacement = uniqueMatches.length === 1 ? `${uniqueMatches[0]} ` : commonPrefix;

    let completedSegment: string;
    if (endsWithSpace) {
      completedSegment = `${segment}${replacement}`;
    } else if (tokens.length === 0) {
      completedSegment = replacement;
    } else {
      const priorPrefix = segment.slice(0, segment.length - partial.length);
      completedSegment = `${priorPrefix}${replacement}`;
    }

    return {
      completed: `${prefixBeforeSegment}${leadingWs}${completedSegment}`,
      matches: uniqueMatches,
      commonPrefix,
      tokenIndex,
    };
  }

  private getCvarValueCandidates(cvarName: string): string[] {
    const def = this.cvars.getDef(cvarName);
    if (!def) return [];
    const enumOpts = getEnumOptionsFromDef(def);
    if (enumOpts) return [...enumOpts];
    if (def.type === 'boolean') return ['true', 'false', '1', '0'];
    return [];
  }
}
