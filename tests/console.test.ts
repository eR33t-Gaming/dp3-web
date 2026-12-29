import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CVAR_STORAGE_KEY,
  CvarRegistry,
  DEFAULT_CVAR_DEFS,
  StorageLike,
  createDefaultCvarRegistry,
} from '../apps/client/src/console/cvarRegistry.js';
import {
  DEFAULT_KEYBINDS,
  KEYBIND_STORAGE_KEY,
  KNOWN_Q2_KEYS,
  KeybindStore,
  SAFE_DEFAULT_KEYS,
  createDefaultKeybindStore,
  keyboardCodeToQ2Key,
  mouseButtonToQ2Key,
  normalizeQ2Key,
} from '../apps/client/src/console/keybindStore.js';
import {
  CROSSHAIR_CVAR_NAMES,
  CROSSHAIR_STYLE_NAMES,
  CrosshairCanvasLike,
  CrosshairCanvasRenderer,
  CrosshairContext2DLike,
  CrosshairStyleId,
  DEFAULT_CROSSHAIR_CONFIG,
  computeCrosshairPrimitives,
  normalizeCrosshairConfig,
} from '../apps/client/src/console/crosshairCanvas.js';
import {
  CALLVOTE_PRESET_VALUES,
  ConsoleEngine,
  Dp2ConsoleBridge,
  FEATURED_DP2_MAPS,
  VALID_CALLVOTE_KINDS,
  VALID_GAME_MODES,
  VALID_SPECTATE_MODES,
  VALID_TEAM_CHOICES,
  attachDp2Console,
  tokenizeCommandLine,
} from '../apps/client/src/console/index.js';

const EXPECTED_CONSOLE_FILES = [
  'cvarRegistry.ts',
  'keybindStore.ts',
  'crosshairCanvas.ts',
  'consoleEngine.ts',
  'consoleUi.ts',
  'index.ts',
];

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CONSOLE_DIR = path.join(REPO_ROOT, 'apps', 'client', 'src', 'console');

function createMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function createMockCanvas2D(): {
  canvas: CrosshairCanvasLike;
  ctx: CrosshairContext2DLike;
  calls: { clearRect: number; fillRect: number; stroke: number; arc: number; moveTo: number; lineTo: number };
} {
  const calls = { clearRect: 0, fillRect: 0, stroke: 0, arc: 0, moveTo: 0, lineTo: 0 };
  const ctx: CrosshairContext2DLike = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    setTransform: vi.fn(),
    clearRect: () => {
      calls.clearRect++;
    },
    fillRect: () => {
      calls.fillRect++;
    },
    beginPath: () => {},
    moveTo: () => {
      calls.moveTo++;
    },
    lineTo: () => {
      calls.lineTo++;
    },
    arc: () => {
      calls.arc++;
    },
    stroke: () => {
      calls.stroke++;
    },
  };
  const canvas: CrosshairCanvasLike = {
    width: 0,
    height: 0,
    style: {},
    getContext: () => ctx,
  };
  return { canvas, ctx, calls };
}

// ============================================================================
// 1. CVAR REGISTRY (cvarRegistry.ts)
// ============================================================================

describe('Round 6 Lane J: CvarRegistry (Q2/DP2 live cvars)', () => {
  it('registers all 21 classic DP2/DP3 cvars with case-insensitive lookup & defaults', () => {
    const storage = createMemoryStorage();
    const cvars = createDefaultCvarRegistry(storage);

    expect(DEFAULT_CVAR_DEFS.length).toBeGreaterThanOrEqual(21);
    expect(cvars.getNumber('fov')).toBe(98);
    expect(cvars.getNumber('FOV')).toBe(98);
    expect(cvars.getNumber('sensitivity')).toBe(1.0);
    expect(cvars.getString('name')).toBe('Blitz');
    expect(cvars.getBoolean('cl_showfps')).toBe(true);
    expect(cvars.getNumber('cl_crosshair_style')).toBe(2);
    expect(cvars.getString('cl_crosshair_color')).toBe('#39ff88');
    expect(cvars.getString('cl_camera_feel')).toBe('esports_full');
    expect(cvars.getBoolean('cl_speed_fov')).toBe(true);
    expect(cvars.getString('hud_waypoints')).toBe('off');
    expect(cvars.getString('r_preset')).toBe('esports');
    expect(cvars.getBoolean('r_gtao')).toBe(false);
    expect(cvars.getNumber('s_volume')).toBeCloseTo(0.85, 5);
    expect(cvars.getString('sv_lagcomp_mode')).toBe('off');
    expect(cvars.getString('sv_physics_preset')).toBe('q2_plus_arena');
    expect(cvars.getString('sv_ruleset')).toBe('classic_dp2_golden');
    expect(cvars.getNumber('con_alpha')).toBeCloseTo(0.9, 5);
    expect(cvars.getNumber('con_height')).toBeCloseTo(0.42, 5);
  });

  it('clamps numeric/integer/string bounds and rejects invalid enums, empty names, and bad hex colors', () => {
    const cvars = createDefaultCvarRegistry(createMemoryStorage());

    // Numeric clamping
    const highFov = cvars.set('fov', 240);
    expect(highFov.ok).toBe(true);
    expect(highFov.clamped).toBe(true);
    expect(highFov.value).toBe(125);

    const lowFov = cvars.set('fov', '10');
    expect(lowFov.ok).toBe(true);
    expect(lowFov.clamped).toBe(true);
    expect(lowFov.value).toBe(75);

    // Integer rounding + clamping
    const styleRes = cvars.set('cl_crosshair_style', 3.6);
    expect(styleRes.ok).toBe(true);
    expect(styleRes.value).toBe(4);
    expect(cvars.set('cl_crosshair_style', 99).value).toBe(5);

    // String trimming & maxLen truncation; empty rejected
    expect(cvars.set('name', '   ').ok).toBe(false);
    const longName = cvars.set('name', 'VeryLongTournamentHandle12345');
    expect(longName.ok).toBe(true);
    expect(longName.clamped).toBe(true);
    expect(String(longName.value).length).toBe(18);

    // Enum validation (including hud_waypoints numeric aliases 0/1/2 -> off/minimal/full)
    expect(cvars.set('r_preset', 'ultra').ok).toBe(true);
    expect(cvars.set('r_preset', 'potato_mode').ok).toBe(false);
    expect(cvars.getString('r_preset')).toBe('ultra');

    expect(cvars.getString('hud_waypoints')).toBe('off');
    expect(cvars.set('hud_waypoints', '1').value).toBe('minimal');
    expect(cvars.set('hud_waypoints', '2').value).toBe('full');
    expect(cvars.set('hud_waypoints', '0').value).toBe('off');
    expect(cvars.set('hud_waypoints', 'minimal').value).toBe('minimal');
    expect(cvars.set('hud_waypoints', 'full').value).toBe('full');
    expect(cvars.set('hud_waypoints', 'neon_beacon').ok).toBe(false);
    expect(cvars.getString('hud_waypoints')).toBe('full');

    // Hex color validation + #rgb expansion
    expect(cvars.set('cl_crosshair_color', '#F0A').value).toBe('#ff00aa');
    expect(cvars.set('cl_crosshair_color', '#00EEFF').value).toBe('#00eeff');
    expect(cvars.set('cl_crosshair_color', 'neon-pink').ok).toBe(false);
    expect(cvars.getString('cl_crosshair_color')).toBe('#00eeff');
  });

  it('separates session-only set from persistent seta archive, reloads safely, and exports autoexec', () => {
    const storage = createMemoryStorage();
    const a = createDefaultCvarRegistry(storage);

    // Session-only set must NOT persist into storage
    const s1 = a.set('fov', 110, { archive: false });
    expect(s1.ok).toBe(true);
    expect(s1.archived).toBe(false);

    // Archived seta MUST persist into storage
    const s2 = a.set('sensitivity', 2.25, { archive: true });
    expect(s2.ok).toBe(true);
    expect(s2.archived).toBe(true);
    expect(storage.getItem(CVAR_STORAGE_KEY)).toContain('2.25');

    // Export autoexec includes archived seta lines
    const cfg = a.exportAutoexec();
    expect(cfg).toContain('seta sensitivity 2.25');
    expect(cfg).not.toContain('seta fov 110');

    // Fresh instance reloads archived cvars cleanly while leaving session-only at default
    const b = createDefaultCvarRegistry(storage);
    expect(b.getNumber('sensitivity')).toBeCloseTo(2.25, 5);
    expect(b.getNumber('fov')).toBe(98);

    // Corrupt storage JSON never throws
    storage.setItem(CVAR_STORAGE_KEY, '{not valid json!!!');
    const c = createDefaultCvarRegistry(storage);
    expect(c.getNumber('fov')).toBe(98);
  });

  it('supports toggle cycling, exact & wildcard listeners, silent sets, and reset/resetAll', () => {
    const cvars = createDefaultCvarRegistry(createMemoryStorage());

    // Boolean toggle
    expect(cvars.getBoolean('r_gtao')).toBe(false);
    cvars.toggle('r_gtao');
    expect(cvars.getBoolean('r_gtao')).toBe(true);

    // Explicit cycle toggle (`toggle r_preset raw esports ultra`)
    cvars.set('r_preset', 'esports');
    expect(cvars.toggle('r_preset', ['raw', 'esports', 'ultra']).value).toBe('ultra');
    expect(cvars.toggle('r_preset', ['raw', 'esports', 'ultra']).value).toBe('raw');
    expect(cvars.toggle('r_preset', ['raw', 'esports', 'ultra']).value).toBe('esports');

    // Exact + prefix wildcard + global '*' listeners
    const exactEvents: string[] = [];
    const chEvents: string[] = [];
    const globalEvents: string[] = [];
    const unsubExact = cvars.onChange('fov', (n, v) => exactEvents.push(`${n}=${v}`));
    cvars.onChange('cl_crosshair_*', (n, v) => chEvents.push(`${n}=${v}`));
    cvars.onChange('*', (n) => globalEvents.push(n));

    cvars.set('fov', 106);
    cvars.set('fov', 106); // unchanged -> should not double-fire
    cvars.set('fov', 112, { silent: true }); // silent -> no listener call
    cvars.set('cl_crosshair_gap', 7);

    expect(exactEvents).toEqual(['fov=106']);
    expect(chEvents).toEqual(['cl_crosshair_gap=7']);
    expect(globalEvents).toEqual(['fov', 'cl_crosshair_gap']);

    unsubExact();
    cvars.set('fov', 100);
    expect(exactEvents.length).toBe(1);

    // List prefix & resetAll
    expect(cvars.list('cl_crosshair_').length).toBe(7);
    cvars.reset('fov');
    expect(cvars.getNumber('fov')).toBe(98);
    cvars.resetAll();
    expect(cvars.getNumber('cl_crosshair_gap')).toBe(4);
    expect(cvars.getBoolean('r_gtao')).toBe(false);
  });
});

// ============================================================================
// 2. KEYBIND STORE (keybindStore.ts)
// ============================================================================

describe('Round 6 Lane J: KeybindStore (Q2/DP2 keybinds & safe defaults)', () => {
  it('normalizes Q2 key aliases, DOM key codes, mouse buttons, and exposes authentic defaults', () => {
    expect(normalizeQ2Key('`')).toBe('~');
    expect(normalizeQ2Key('tilde')).toBe('~');
    expect(normalizeQ2Key('Backquote')).toBe('~');
    expect(normalizeQ2Key('rmb')).toBe('mouse2');
    expect(normalizeQ2Key('mwd')).toBe('mwheeldown');
    expect(normalizeQ2Key('esc')).toBe('escape');
    expect(normalizeQ2Key(' ')).toBe('space');
    expect(normalizeQ2Key('KeyW')).toBe('w');
    expect(normalizeQ2Key('Digit3')).toBe('3');

    expect(keyboardCodeToQ2Key('Space')).toBe('space');
    expect(keyboardCodeToQ2Key('Backquote')).toBe('~');
    expect(keyboardCodeToQ2Key('ControlLeft')).toBe('ctrl');
    expect(mouseButtonToQ2Key(0)).toBe('mouse1');
    expect(mouseButtonToQ2Key(2)).toBe('mouse2');
    expect(KNOWN_Q2_KEYS.length).toBeGreaterThan(50);

    const store = createDefaultKeybindStore(createMemoryStorage());
    expect(store.getBinding('w')).toBe('+forward');
    expect(store.getBinding('space')).toBe('+moveup');
    expect(store.getBinding('mouse2')).toBe('+moveup');
    expect(store.getBinding('mwheeldown')).toBe('+moveup');
    expect(store.getBinding('mouse1')).toBe('+attack');
    expect(store.getBinding('r')).toBe('wipevisor');
    expect(store.getBinding('f2')).toBe('toggle r_preset raw esports ultra');
    expect(store.getBinding('~')).toBe('toggleconsole');
    expect(store.getBinding('y')).toBe('messagemode');
    expect(store.getBinding('u')).toBe('messagemode2');
    expect(store.resolveKeyEvent('KeyW')).toBe('+forward');
    expect(store.resolveKeyEvent('KeyY')).toBe('messagemode');
    expect(store.resolveKeyEvent('KeyU')).toBe('messagemode2');
    expect(store.resolveMouseButton(0)).toBe('+attack');
    expect(store.resolveWheel(120)).toBe('+moveup');
    expect(DEFAULT_KEYBINDS['~']).toBe('toggleconsole');
    expect(DEFAULT_KEYBINDS['y']).toBe('messagemode');
    expect(DEFAULT_KEYBINDS['u']).toBe('messagemode2');
  });

  it('supports bind, unbind, unbindall safe-default preservation, semicolon chaining, and persistence', () => {
    const storage = createMemoryStorage();
    const store = createDefaultKeybindStore(storage);

    // Semicolon-chained command inside a bind
    expect(store.bind('f7', 'fov 110; cl_crosshair_style 3; echo "wide mode"')).toBe(true);
    expect(store.getBinding('f7')).toBe('fov 110; cl_crosshair_style 3; echo "wide mode"');
    expect(storage.getItem(KEYBIND_STORAGE_KEY)).toContain('fov 110; cl_crosshair_style 3');

    const exported = store.exportConfig();
    expect(exported).toContain('bind f7');
    expect(store.getKeysForCommand('+moveup')).toEqual(
      expect.arrayContaining(['space', 'mouse2', 'mwheeldown']),
    );

    // Unbind single key
    expect(store.unbind('f7')).toBe(true);
    expect(store.getBinding('f7')).toBeNull();

    // unbindAll(true) clears gameplay keys while restoring safe keys (`~`, `escape`) so user never locks out!
    store.unbindAll(true);
    expect(store.getBinding('w')).toBeNull();
    for (const safeKey of SAFE_DEFAULT_KEYS) {
      expect(store.getBinding(safeKey)).toBeTruthy();
    }
    expect(store.getBinding('~')).toBe('toggleconsole');

    // Persistence round-trip + resetDefaults
    store.bind('p', 'callvote map pbcup; echo voted');
    const reloaded = createDefaultKeybindStore(storage);
    expect(reloaded.getBinding('p')).toBe('callvote map pbcup; echo voted');
    expect(reloaded.getBinding('~')).toBe('toggleconsole');

    reloaded.resetDefaults();
    expect(reloaded.getBinding('w')).toBe('+forward');
    expect(reloaded.getBinding('k')).toBe('practice_save');
    expect(reloaded.getBinding('l')).toBe('practice_load');
    expect(reloaded.getBinding('f')).toBe('inspect');
    expect(reloaded.getBinding('p')).toBeNull();
  });
});

// ============================================================================
// 3. CROSSHAIR CANVAS CUSTOMIZER (crosshairCanvas.ts)
// ============================================================================

describe('Round 6 Lane J: CrosshairCanvasRenderer (all 6 styles & 0-redraw idle path)', () => {
  it('generates distinct valid primitives for all 6 crosshair styles (0..5) with open-top T-Cross', () => {
    expect(Object.keys(CROSSHAIR_STYLE_NAMES).length).toBe(6);
    expect(CROSSHAIR_CVAR_NAMES.length).toBe(7);

    // Style 0: Off -> zero primitives
    expect(computeCrosshairPrimitives({ style: 0 }, 70, 70)).toEqual([]);

    // Style 1: Classic DP2 Dot -> 1 centered rect
    const s1 = computeCrosshairPrimitives({ style: 1, thickness: 2 }, 70, 70);
    expect(s1.length).toBe(1);
    expect(s1[0].kind).toBe('rect');

    // Style 2: 4-Arm Cross + dot -> 5 rects (4 arms + dot), 4 without dot
    expect(computeCrosshairPrimitives({ style: 2, dot: true }, 70, 70).length).toBe(5);
    expect(computeCrosshairPrimitives({ style: 2, dot: false }, 70, 70).length).toBe(4);

    // Style 3: Spread-Free T-Cross -> 3 arms (NO top arm above centerY - gap!)
    const s3 = computeCrosshairPrimitives({ style: 3, dot: false, gap: 4, size: 8, thickness: 2 }, 70, 70);
    expect(s3.length).toBe(3);
    for (const op of s3) {
      expect(op.kind).toBe('rect');
      if (op.kind === 'rect') {
        expect(op.y).toBeGreaterThanOrEqual(70 - 1.5); // no arm extending upward above center!
      }
    }

    // Style 4: Circle + Center Dot
    const s4 = computeCrosshairPrimitives({ style: 4, dot: true }, 70, 70);
    expect(s4.some((o) => o.kind === 'circle')).toBe(true);
    expect(s4.some((o) => o.kind === 'rect')).toBe(true);

    // Style 5: Classic DP2 Chevron/Bracket Cross
    const s5 = computeCrosshairPrimitives({ style: 5, dot: true }, 70, 70);
    expect(s5.filter((o) => o.kind === 'polyline').length).toBeGreaterThanOrEqual(2);

    // Clamping & hex normalization
    const norm = normalizeCrosshairConfig({
      style: 99 as CrosshairStyleId,
      color: '#0F8',
      size: 100,
      gap: -5,
      thickness: 0,
    });
    expect(norm.style).toBe(5);
    expect(norm.color).toBe('#00ff88');
    expect(norm.size).toBe(28);
    expect(norm.gap).toBe(0);
    expect(norm.thickness).toBe(1);
    expect(DEFAULT_CROSSHAIR_CONFIG.style).toBe(2);
  });

  it('executes strictly 0 Canvas2D calls when idle and live-syncs cl_crosshair_* cvars', () => {
    const { canvas, calls } = createMockCanvas2D();
    const cvars = createDefaultCvarRegistry(createMemoryStorage());
    const renderer = new CrosshairCanvasRenderer({ canvas, dpr: 1 });
    renderer.attachToRegistry(cvars);

    // First render paints initial state
    expect(renderer.renderIfDirty()).toBe(true);
    expect(renderer.getRenderCount()).toBe(1);
    const snapClear = calls.clearRect;
    const snapFill = calls.fillRect;

    // 100 idle frames -> strictly FALSE and ZERO Canvas2D calls!
    for (let i = 0; i < 100; i++) {
      expect(renderer.renderIfDirty()).toBe(false);
    }
    expect(renderer.getRenderCount()).toBe(1);
    expect(calls.clearRect).toBe(snapClear);
    expect(calls.fillRect).toBe(snapFill);

    // Unrelated cvar does NOT trigger redraw
    cvars.set('fov', 110);
    expect(renderer.isDirty()).toBe(false);
    expect(renderer.renderIfDirty()).toBe(false);
    expect(renderer.getRenderCount()).toBe(1);

    // Crosshair cvar change triggers exactly 1 dirty redraw across styles 0..5
    for (const style of [0, 1, 2, 3, 4, 5] as CrosshairStyleId[]) {
      cvars.set('cl_crosshair_style', style);
      expect(renderer.isDirty()).toBe(true);
      expect(renderer.renderIfDirty()).toBe(true);
      expect(renderer.renderIfDirty()).toBe(false);
    }

    cvars.set('cl_crosshair_color', '#ff3b4d');
    expect(renderer.getConfig().color).toBe('#ff3b4d');
    expect(renderer.renderIfDirty()).toBe(true);

    renderer.dispose();
  });
});

// ============================================================================
// 4. CONSOLE ENGINE: PARSER, COMMANDS, RING BUFFER, HISTORY & TAB AUTOCOMPLETE
// ============================================================================

describe('Round 6 Lane J: ConsoleEngine (Q2/DP2 parser, commands, scrollback, history & autocomplete)', () => {
  it('tokenizes quotes, escaped quotes, unquoted semicolons, // comments, and $cvar / ${cvar} expansion', () => {
    const vars: Record<string, string> = { fov: '105', name: 'Blitz' };
    const expand = (k: string) => vars[k.toLowerCase()];

    // Unquoted semicolon chaining + quoted string preserving spaces & inner semicolons + // comment
    const stmts = tokenizeCommandLine(
      'bind f7 "fov 110; echo \\"wide $name\\""; echo ${fov} // trailing comment\nset cl_showfps 1',
      expand,
    );
    expect(stmts).toEqual([
      ['bind', 'f7', 'fov 110; echo "wide Blitz"'],
      ['echo', '105'],
      ['set', 'cl_showfps', '1'],
    ]);

    // Comments inside double quotes are preserved verbatim
    const urlStmt = tokenizeCommandLine('echo "https://play.er33t.com // ok"');
    expect(urlStmt).toEqual([['echo', 'https://play.er33t.com // ok']]);
  });

  it('executes all Q2/DP2 console commands, direct cvar shorthand, bind actions, and exec scripts', () => {
    const storage = createMemoryStorage();
    const bridge: Required<
      Pick<
        Dp2ConsoleBridge,
        | 'switchMap'
        | 'setMode'
        | 'callvote'
        | 'vote'
        | 'spectate'
        | 'switchTeam'
        | 'disconnect'
        | 'toggleMenu'
        | 'wipeVisor'
        | 'screenshot'
        | 'toggleClipRecord'
        | 'toggleCleanHud'
      >
    > &
      Dp2ConsoleBridge = {
      switchMap: vi.fn(),
      setMode: vi.fn(),
      callvote: vi.fn(),
      vote: vi.fn(),
      spectate: vi.fn(),
      switchTeam: vi.fn(),
      disconnect: vi.fn(),
      toggleMenu: vi.fn(),
      wipeVisor: vi.fn(),
      screenshot: vi.fn(),
      toggleClipRecord: vi.fn(),
      toggleCleanHud: vi.fn(),
      getMapNames: () => ['pbcup', 'blitz', 'custom_arena'],
      getStatus: () => ({
        connected: true,
        roomId: 'ROOM-1',
        mapName: 'pbcup',
        mode: 'ctf',
        humans: 1,
        bots: 7,
        fps: 180,
        pingMs: 12,
        backend: 'WebGPU',
        preset: 'esports',
        scores: { 1: 3, 2: 1 },
      }),
    };

    const cvars = createDefaultCvarRegistry(storage);
    const keybinds = createDefaultKeybindStore(storage);
    const engine = new ConsoleEngine({ cvars, keybinds, bridge, greeting: false });

    // Direct Q2 cvar shorthand query & assignment
    engine.execute('fov');
    expect(engine.getLines().some((l) => l.text.includes('fov') && l.text.includes('98'))).toBe(true);
    engine.execute('fov 108');
    expect(cvars.getNumber('fov')).toBe(108);

    // set / seta / toggle / reset / echo / help / cvarlist / cmdlist / status
    engine.execute('seta sensitivity 1.75; toggle r_preset raw esports ultra; echo "sens=$sensitivity"');
    expect(cvars.getNumber('sensitivity')).toBeCloseTo(1.75, 5);
    expect(storage.getItem(CVAR_STORAGE_KEY)).toContain('1.75');
    expect(cvars.getString('r_preset')).toBe('ultra');
    expect(engine.getLines().some((l) => l.text.includes('sens=1.75'))).toBe(true);

    engine.execute('reset fov');
    expect(cvars.getNumber('fov')).toBe(98);

    // Match/server commands
    engine.execute('map pbcup; mode instagib; callvote map blitz; vote yes; vote no');
    expect(bridge.switchMap).toHaveBeenCalledWith('pbcup', undefined);
    expect(bridge.setMode).toHaveBeenCalledWith('instagib');
    expect(bridge.callvote).toHaveBeenCalledWith('map', 'blitz');
    expect(bridge.vote).toHaveBeenNthCalledWith(1, true);
    expect(bridge.vote).toHaveBeenNthCalledWith(2, false);

    engine.execute('spectate free; team 2; status; disconnect');
    expect(bridge.spectate).toHaveBeenCalledWith('free');
    expect(bridge.switchTeam).toHaveBeenCalledWith('2');
    expect(bridge.disconnect).toHaveBeenCalledTimes(1);
    expect(engine.getLines().some((l) => l.text.includes('ROOM-1') || l.text.includes('pbcup'))).toBe(true);

    // Keybind commands + safe unbindall
    engine.execute('bind f7 "fov 115; echo hi"; bindlist; unbind f7; unbindall');
    expect(keybinds.getBinding('f7')).toBeNull();
    expect(keybinds.getBinding('~')).toBe('toggleconsole');

    // cvarlist / cmdlist / help / clear / exec
    engine.execute('cvarlist cl_crosshair_; cmdlist call; help');
    expect(engine.getLines().some((l) => l.text.includes('cl_crosshair_style'))).toBe(true);
    expect(engine.getLines().some((l) => l.text.includes('callvote'))).toBe(true);

    engine.execute('clear');
    expect(engine.getLineCount()).toBe(0);

    // Inline multi-line exec script
    engine.execute('exec "set fov 112\\nseta cl_crosshair_style 3\\necho exec_ok"');
    expect(cvars.getNumber('fov')).toBe(112);
    expect(cvars.getNumber('cl_crosshair_style')).toBe(3);
    expect(engine.getLines().some((l) => l.text.includes('exec_ok'))).toBe(true);

    // Action aliases routed to bridge
    engine.execute('wipevisor; screenshot; clip_record; toggle_cleanhud; togglemenu');
    expect(bridge.wipeVisor).toHaveBeenCalledTimes(1);
    expect(bridge.screenshot).toHaveBeenCalledTimes(1);
    expect(bridge.toggleClipRecord).toHaveBeenCalledTimes(1);
    expect(bridge.toggleCleanHud).toHaveBeenCalledTimes(1);
    expect(bridge.toggleMenu).toHaveBeenCalledTimes(1);
  });

  it('enforces O(1) ring-buffered scrollback cap (512) and ↑/↓ history cap (128) with draft preservation', () => {
    const engine = new ConsoleEngine({ maxLines: 512, maxHistory: 128, greeting: false });

    // Exceed 512 lines -> strictly capped at 512, keeping newest lines in chronological order
    for (let i = 0; i < 620; i++) {
      engine.log(`line_${i}`, 'info');
    }
    expect(engine.getLineCount()).toBe(512);
    const lines = engine.getLines();
    expect(lines.length).toBe(512);
    expect(lines[0].text).toBe('line_108');
    expect(lines[511].text).toBe('line_619');

    // Exceed 128 history entries -> strictly capped at 128
    for (let i = 0; i < 150; i++) {
      engine.execute(`echo hist_${i}`);
    }
    expect(engine.getHistory().length).toBe(128);
    expect(engine.getHistory()[127]).toBe('echo hist_149');

    // Up/Down navigation preserves live unsent draft!
    expect(engine.historyUp('my_wip_draft')).toBe('echo hist_149');
    expect(engine.historyUp('ignored')).toBe('echo hist_148');
    expect(engine.historyDown()).toBe('echo hist_149');
    expect(engine.historyDown()).toBe('my_wip_draft');
  });

  it('provides smart Tab-autocomplete across commands, cvars, enum values, keys, modes, callvote, and all 10 featured DP2 maps', () => {
    expect(FEATURED_DP2_MAPS.length).toBe(10);
    expect(VALID_GAME_MODES).toEqual(['ctf', 'elim', 'duel', 'instagib', 'koth', 'tdm', 'siege', 'pong']);
    expect(VALID_CALLVOTE_KINDS).toEqual(['map', 'mode', 'preset']);
    expect(VALID_SPECTATE_MODES).toEqual(['chase', 'free', 'auto', 'none']);
    expect(CALLVOTE_PRESET_VALUES.length).toBeGreaterThanOrEqual(6);

    const engine = new ConsoleEngine({
      bridge: { getMapNames: () => ['custom_speedball'] },
      greeting: false,
    });

    // Command completion
    const cmdAc = engine.autocomplete('callv');
    expect(cmdAc.matches).toContain('callvote');
    expect(cmdAc.completed).toBe('callvote ');

    // Cvar name completion
    const cvarAc = engine.autocomplete('cl_crosshair_st');
    expect(cvarAc.matches).toContain('cl_crosshair_style');

    // Enum cvar value completion
    const enumAc = engine.autocomplete('r_preset u');
    expect(enumAc.matches).toContain('ultra');
    expect(enumAc.completed).toBe('r_preset ultra ');

    const lagAc = engine.autocomplete('set sv_lagcomp_mode ');
    expect(lagAc.matches).toEqual(expect.arrayContaining(['off', 'forward', 'rewind']));

    // Keybind key completion
    const keyAc = engine.autocomplete('bind mwheel');
    expect(keyAc.matches).toEqual(expect.arrayContaining(['mwheeldown', 'mwheelup']));

    // Mode & callvote completion
    const modeAc = engine.autocomplete('mode in');
    expect(modeAc.matches).toContain('instagib');
    const cvKindAc = engine.autocomplete('callvote ');
    expect(cvKindAc.matches).toEqual(expect.arrayContaining(['map', 'mode', 'preset']));
    const cvPresetAc = engine.autocomplete('callvote preset classic_');
    expect(cvPresetAc.matches).toContain('classic_dp2_golden');

    // All 10 featured DP2 maps + live bridge map appear in `map ` autocomplete!
    const allMapsAc = engine.autocomplete('map ');
    for (const m of FEATURED_DP2_MAPS) {
      expect(allMapsAc.matches).toContain(m);
    }
    expect(allMapsAc.matches).toContain('custom_speedball');

    const pbAc = engine.autocomplete('map pb');
    expect(pbAc.matches).toEqual(expect.arrayContaining(['pbcup', 'pbcup_sassault']));
    expect(pbAc.commonPrefix).toBe('pbcup');
  });

  it('executes DP2 demo commands (record, stop, playdemo, highlight) with clamping, help, cmdlist, and Tab-autocomplete', () => {
    const startDemoRecord = vi.fn((name?: string) => `REC:${name ?? 'auto'}`);
    const stopDemoRecord = vi.fn(() => 'STOP_REC');
    const playDemo = vi.fn((name?: string) => `PLAY:${name ?? 'latest'}`);
    const captureHighlight = vi.fn((sec?: number) => `HL:${sec}`);
    const stopDemoPlayback = vi.fn(() => 'STOP_PLAY');

    const engine = new ConsoleEngine({
      bridge: {
        startDemoRecord,
        stopDemoRecord,
        playDemo,
        captureHighlight,
        stopDemoPlayback,
      },
      greeting: false,
    });

    // record [name]
    engine.execute('record');
    expect(startDemoRecord).toHaveBeenNthCalledWith(1, undefined);
    engine.execute('record pbcup_finals');
    expect(startDemoRecord).toHaveBeenNthCalledWith(2, 'pbcup_finals');
    expect(engine.getLines().some((l) => l.text === 'REC:pbcup_finals')).toBe(true);

    // stop -> invokes both stopDemoRecord and stopDemoPlayback
    engine.execute('stop');
    expect(stopDemoRecord).toHaveBeenCalledTimes(1);
    expect(stopDemoPlayback).toHaveBeenCalledTimes(1);
    expect(engine.getLines().some((l) => l.text === 'STOP_REC')).toBe(true);
    expect(engine.getLines().some((l) => l.text === 'STOP_PLAY')).toBe(true);

    // playdemo [name]
    engine.execute('playdemo');
    expect(playDemo).toHaveBeenNthCalledWith(1, undefined);
    engine.execute('playdemo pbcup_finals.dp3demo');
    expect(playDemo).toHaveBeenNthCalledWith(2, 'pbcup_finals.dp3demo');
    expect(engine.getLines().some((l) => l.text === 'PLAY:pbcup_finals.dp3demo')).toBe(true);

    // highlight [seconds]: default 15, clamped [1, 20], rejects non-numeric input
    engine.execute('highlight');
    expect(captureHighlight).toHaveBeenNthCalledWith(1, 15);
    engine.execute('highlight 0');
    expect(captureHighlight).toHaveBeenNthCalledWith(2, 1);
    engine.execute('highlight 99');
    expect(captureHighlight).toHaveBeenNthCalledWith(3, 20);
    engine.execute('highlight 10');
    expect(captureHighlight).toHaveBeenNthCalledWith(4, 10);
    engine.execute('highlight bogus');
    expect(captureHighlight).toHaveBeenCalledTimes(4);
    expect(engine.getLines().some((l) => l.level === 'warn' && l.text.includes('highlight'))).toBe(true);

    // Included in help, cmdlist, and Tab-autocomplete (including highlight durations 5/10/15/20)
    engine.clear();
    engine.execute('help');
    const helpText = engine.getLines().map((l) => l.text).join('\n');
    for (const cmd of ['record', 'stop', 'playdemo', 'highlight']) {
      expect(helpText).toContain(cmd);
    }

    engine.clear();
    engine.execute('cmdlist');
    const cmdlistText = engine.getLines().map((l) => l.text).join('\n');
    for (const cmd of ['record', 'stop', 'playdemo', 'highlight']) {
      expect(cmdlistText).toContain(cmd);
    }

    expect(engine.autocomplete('rec').matches).toContain('record');
    expect(engine.autocomplete('sto').matches).toContain('stop');
    expect(engine.autocomplete('playd').matches).toContain('playdemo');
    expect(engine.autocomplete('highl').matches).toContain('highlight');
    expect(engine.autocomplete('highlight ').matches).toEqual(['10', '15', '20', '5']);

    // Safe graceful warnings when no replay bridge callbacks are bound
    const bare = new ConsoleEngine({ greeting: false });
    bare.execute('record; stop; playdemo; highlight 12');
    expect(bare.getLines().filter((l) => l.level === 'warn').length).toBe(4);
  });

  it('executes classic DP2 chat, 4-team join, gear-drop, and messagemode commands with Tab-autocomplete', () => {
    const sendChat = vi.fn((scope: 'all' | 'team', text: string) => `CHAT:${scope}:${text}`);
    const setTeam = vi.fn((choice: string) => `TEAM:${choice}`);
    const dropGear = vi.fn((kind: string) => `DROP:${kind}`);
    const openChatInput = vi.fn();

    const engine = new ConsoleEngine({
      bridge: { sendChat, setTeam, dropGear, openChatInput },
      greeting: false,
    });

    // say & say_team
    engine.execute('say gg wp everyone');
    expect(sendChat).toHaveBeenNthCalledWith(1, 'all', 'gg wp everyone');
    engine.execute('say_team rushing left bunker');
    expect(sendChat).toHaveBeenNthCalledWith(2, 'team', 'rushing left bunker');
    expect(engine.getLines().some((l) => l.text === 'CHAT:team:rushing left bunker')).toBe(true);

    // Empty say/say_team emits usage warning without calling bridge
    engine.execute('say; say_team');
    expect(sendChat).toHaveBeenCalledTimes(2);
    expect(engine.getLines().filter((l) => l.level === 'warn').length).toBeGreaterThanOrEqual(2);

    // join & widened team (all 4 teams + color names + short aliases + auto + obs/spectate)
    engine.execute('join red; join blue; join yellow; join purple; join 3; join 4; join auto; join obs; join spectate');
    expect(setTeam.mock.calls.map((c) => c[0])).toEqual([
      'red',
      'blue',
      'yellow',
      'purple',
      '3',
      '4',
      'auto',
      'obs',
      'spectate',
    ]);
    engine.execute('team y; team p; team observer; join swap');
    expect(setTeam.mock.calls.slice(9).map((c) => c[0])).toEqual(['yellow', 'purple', 'spectate', 'auto']);

    // Invalid join warns cleanly
    const callsBeforeInvalid = setTeam.mock.calls.length;
    engine.execute('join chartreuse; join');
    expect(setTeam.mock.calls.length).toBe(callsBeforeInvalid);

    // Spectate fallback when neither setTeam nor switchTeam is bound
    const spectateOnly = vi.fn();
    const specEngine = new ConsoleEngine({ bridge: { spectate: spectateOnly }, greeting: false });
    specEngine.execute('join obs; join spectate');
    expect(spectateOnly).toHaveBeenCalledTimes(2);
    expect(spectateOnly).toHaveBeenCalledWith('chase');

    // Gear-drop commands: dropgun, dropflag, dropco2, emptyco2
    engine.execute('dropgun; dropflag; dropco2; emptyco2');
    expect(dropGear.mock.calls.map((c) => c[0])).toEqual(['gun', 'flag', 'co2', 'emptyco2']);
    expect(engine.getLines().some((l) => l.text === 'DROP:emptyco2')).toBe(true);

    // messagemode / messagemode2 open [Y]/[U] chat prompts
    engine.execute('messagemode; messagemode2');
    expect(openChatInput).toHaveBeenNthCalledWith(1, 'all');
    expect(openChatInput).toHaveBeenNthCalledWith(2, 'team');

    // Included in help, cmdlist, and Tab-autocomplete
    engine.clear();
    engine.execute('help');
    const helpText = engine.getLines().map((l) => l.text).join('\n');
    for (const cmd of ['say', 'say_team', 'join', 'dropgun', 'dropflag', 'dropco2', 'emptyco2']) {
      expect(helpText).toContain(cmd);
    }

    engine.clear();
    engine.execute('cmdlist');
    const cmdText = engine.getLines().map((l) => l.text).join('\n');
    for (const cmd of ['say', 'say_team', 'join', 'dropgun', 'dropflag', 'dropco2', 'emptyco2']) {
      expect(cmdText).toContain(cmd);
    }

    expect(engine.autocomplete('say_').matches).toContain('say_team');
    expect(engine.autocomplete('drop').matches).toEqual(
      expect.arrayContaining(['dropco2', 'dropflag', 'dropgun']),
    );
    expect(engine.autocomplete('emptyc').matches).toContain('emptyco2');
    expect(engine.autocomplete('join ').matches).toEqual(expect.arrayContaining([...VALID_TEAM_CHOICES]));
    expect(engine.autocomplete('team ').matches).toEqual(expect.arrayContaining([...VALID_TEAM_CHOICES]));

    // Bare bridge warns gracefully on chat & gear-drop commands
    const bare = new ConsoleEngine({ greeting: false });
    bare.execute('say hello; say_team hi; dropgun; dropflag; dropco2; emptyco2');
    expect(bare.getLines().filter((l) => l.level === 'warn').length).toBe(6);
  });
});

// ============================================================================
// 5. END-TO-END attachDp2Console(mockBridge) & ZERO SIDE-EFFECTS WHEN CLOSED
// ============================================================================

describe('Round 6 Lane J: attachDp2Console end-to-end & strictly zero side-effects when closed', () => {
  it('causes strictly zero bridge side-effects when closed and executes end-to-end commands cleanly', () => {
    const storage = createMemoryStorage();
    const onCvarChange = vi.fn();
    const onOpenChange = vi.fn();
    const switchMap = vi.fn();
    const callvote = vi.fn();
    const vote = vi.fn();

    const handle = attachDp2Console(
      {
        onCvarChange,
        onOpenChange,
        switchMap,
        callvote,
        vote,
      },
      { storage, parent: null, bindGlobalEvents: false, greeting: false },
    );

    // Closed by default -> ZERO bridge calls triggered on mount/startup!
    expect(handle.isOpen()).toBe(false);
    expect(onCvarChange).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(switchMap).not.toHaveBeenCalled();

    // While closed, ordinary gameplay keys return false and trigger zero side-effects!
    const fakeKey = (code: string, key: string) =>
      ({
        code,
        key,
        target: null,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        stopImmediatePropagation: vi.fn(),
      }) as unknown as KeyboardEvent;

    const wKey = fakeKey('KeyW', 'w');
    expect(handle.handleKeyDown(wKey)).toBe(false);
    expect(wKey.preventDefault).not.toHaveBeenCalled();
    expect(handle.isOpen()).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalled();

    // Pressing `~` / Backquote opens console cleanly, blocks game keys while open, Escape closes!
    const tilde = fakeKey('Backquote', '`');
    expect(handle.handleKeyDown(tilde)).toBe(true);
    expect(handle.isOpen()).toBe(true);
    expect(onOpenChange).toHaveBeenCalledWith(true);

    const blockedW = fakeKey('KeyW', 'w');
    expect(handle.handleKeyDown(blockedW)).toBe(true);

    const esc = fakeKey('Escape', 'Escape');
    expect(handle.handleKeyDown(esc)).toBe(true);
    expect(handle.isOpen()).toBe(false);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);

    // End-to-end command execution flows across cvars, crosshair, keybinds, and bridge!
    handle.execute('seta fov 106; cl_crosshair_style 4; cl_crosshair_color #ffcf33; map castle1; callvote mode elim; vote yes');
    expect(handle.cvars.getNumber('fov')).toBe(106);
    expect(handle.crosshair.getConfig().style).toBe(4);
    expect(handle.crosshair.getConfig().color).toBe('#ffcf33');
    expect(onCvarChange).toHaveBeenCalledWith('fov', 106);
    expect(switchMap).toHaveBeenCalledWith('castle1', undefined);
    expect(callvote).toHaveBeenCalledWith('mode', 'elim');
    expect(vote).toHaveBeenCalledWith(true);

    // Clean disposal detaches all listeners so later cvar changes do not leak to bridge
    onCvarChange.mockClear();
    handle.dispose();
    handle.cvars.set('fov', 90);
    expect(onCvarChange).not.toHaveBeenCalled();
  });
});

// ============================================================================
// 0. STATIC SAFETY GUARDRAIL FOR CONSOLE MODULES
// ============================================================================

describe('Round 6 Lane J: Console module static safety', () => {
  it('delivers all 6 standalone modules under apps/client/src/console/ with zero bare "three" imports', () => {
    expect(fs.existsSync(CONSOLE_DIR)).toBe(true);
    const files = fs
      .readdirSync(CONSOLE_DIR, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith('.ts'))
      .map((d) => path.join(CONSOLE_DIR, d.name));
    const basenames = files.map((f) => path.basename(f));
    for (const expected of EXPECTED_CONSOLE_FILES) {
      expect(basenames).toContain(expected);
    }
    const bareThreeImport = /(?:import|export)\s+[^'"]*from\s+['"]three['"]/;
    const violations = files.filter((f) => bareThreeImport.test(fs.readFileSync(f, 'utf8')));
    expect(violations).toEqual([]);
  });
});
