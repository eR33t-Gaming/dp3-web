import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  CVAR_STORAGE_KEY,
  createDefaultCvarRegistry,
  type StorageLike,
} from '../apps/client/src/console/cvarRegistry.js';
import {
  BROADCAST_CAMERA_MODES,
  BROADCAST_HUD_STYLE_ID,
  CASTER_CLEAN_BODY_CLASS,
  SpectatorBroadcastHudController,
  computeKillcamProgress,
  formatHitZoneLabel,
  formatMarkerShortLabel,
  getNextBroadcastCameraMode,
  parseSpectateDeepLink,
  partitionBroadcastRosters,
  type BroadcastHudState,
  type BroadcastPlayerInfo,
  type KillcamState,
} from '../apps/client/src/ui/spectatorBroadcastHud.js';
import {
  GAMEMODE_HUD_STYLE_ID,
  GamemodeHudController,
  WAVE6_HUD_MODES,
  buildGamemodeHudViewModel,
  computeTdmLeadSummary,
  formatSiegeClock,
  isWave6HudMode,
  normalizeProgressFraction,
} from '../apps/client/src/ui/gamemodeHud.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

// ============================================================================
// MEMORY STORAGE + LIGHTWEIGHT FAKE DOM HARNESS (ZERO CHROME / ZERO JSDOM)
// ============================================================================

function createMemoryStorage(): StorageLike & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

class FakeClassList {
  private readonly set = new Set<string>();
  add(...tokens: string[]): void {
    for (const t of tokens) if (t) this.set.add(t);
  }
  remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
  }
  contains(token: string): boolean {
    return this.set.has(token);
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === undefined) {
      if (this.set.has(token)) {
        this.set.delete(token);
        return false;
      }
      this.set.add(token);
      return true;
    }
    if (force) {
      this.set.add(token);
      return true;
    }
    this.set.delete(token);
    return false;
  }
}

class FakeElement {
  tagName: string;
  id = '';
  private _className = '';
  readonly classList = new FakeClassList();
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  parentNode: FakeElement | null = null;
  private _textContent = '';
  type = '';
  disabled = false;
  private readonly listeners = new Map<string, ((ev: unknown) => void)[]>();

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  get className(): string {
    return this._className;
  }

  set className(val: string) {
    this._className = val;
    for (const tok of val.split(/\s+/)) {
      if (tok) this.classList.add(tok);
    }
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }

  set textContent(val: string) {
    this._textContent = val;
    this.children.length = 0;
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    child.parentElement = null;
    child.parentNode = null;
    return child;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === 'id') this.id = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }

  removeEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }

  click(): void {
    if (this.disabled) return;
    const arr = this.listeners.get('click') ?? [];
    for (const fn of [...arr]) {
      fn({ target: this, preventDefault: vi.fn(), stopPropagation: vi.fn() });
    }
  }

  private matchesSimpleSelector(selector: string): boolean {
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('[') && selector.endsWith(']')) {
      const inner = selector.slice(1, -1);
      const eqIdx = inner.indexOf('=');
      if (eqIdx > 0) {
        const attr = inner.slice(0, eqIdx).trim();
        const rawVal = inner.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (attr.startsWith('data-')) {
          const camel = attr
            .slice(5)
            .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
          return this.dataset[camel] === rawVal || this.attributes.get(attr) === rawVal;
        }
        return this.attributes.get(attr) === rawVal;
      }
      return this.attributes.has(inner);
    }
    return this.tagName === selector.toUpperCase();
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.matchesSimpleSelector(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function createFakeDocument(): { doc: Document; body: FakeElement; head: FakeElement } {
  const head = new FakeElement('head');
  const body = new FakeElement('body');
  const fakeDoc = {
    head,
    body,
    documentElement: body,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => body.querySelector(`#${id}`) ?? head.querySelector(`#${id}`),
    querySelector: (sel: string) => body.querySelector(sel) ?? head.querySelector(sel),
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
  };
  return { doc: fakeDoc as unknown as Document, body, head };
}

function buildSamplePlayers(): BroadcastPlayerInfo[] {
  return [
    {
      id: 'p1',
      name: 'Blitz',
      team: 1,
      alive: true,
      marker: 'autococker',
      ammo: 164,
      hopperMax: 200,
      co2Percent: 82,
      kills: 11,
      deaths: 3,
      captures: 2,
      carryingFlagId: 'flag_blue',
    },
    {
      id: 'p2',
      name: 'Delirum',
      team: 1,
      alive: false,
      marker: 'carbine',
      ammo: 120,
      hopperMax: 200,
      co2Percent: 60,
      kills: 5,
      deaths: 4,
      captures: 0,
      carryingFlagId: null,
    },
    {
      id: 'p3',
      name: '<img src=x onerror=alert(1)>',
      team: 2,
      alive: true,
      marker: 'automag',
      ammo: 190,
      hopperMax: 200,
      co2Percent: 95,
      kills: 9,
      deaths: 2,
      captures: 1,
      carryingFlagId: null,
    },
    {
      id: 'p4',
      name: 'Viper',
      team: 3,
      alive: true,
      marker: 'pgp',
      ammo: 12,
      hopperMax: 15,
      co2Percent: 45,
      kills: 6,
      deaths: 5,
      captures: 0,
      carryingFlagId: null,
    },
    {
      id: 'p5',
      name: 'Nova',
      team: 4,
      alive: true,
      marker: 'spyder',
      ammo: 140,
      hopperMax: 200,
      co2Percent: 77,
      kills: 7,
      deaths: 3,
      captures: 1,
      carryingFlagId: null,
    },
    {
      id: 'spec1',
      name: 'CasterCam',
      team: 0,
      alive: false,
      isSpectator: true,
      marker: 'autococker',
      ammo: 0,
      hopperMax: 200,
      co2Percent: 0,
      kills: 0,
      deaths: 0,
      captures: 0,
    },
  ];
}

// ============================================================================
// 1. WAVE 6 CVARS (cvarRegistry.ts)
// ============================================================================

describe('Wave 6 Phase 1: Wave 6 CVars (cl_killcam, r_atmosphere, r_weather, s_ambient_volume)', () => {
  it('registers defaults, validates enums/bounds, clamps ambient volume, and persists automatically to storage', () => {
    const storage = createMemoryStorage();
    const cvars = createDefaultCvarRegistry(storage);

    // Defaults
    expect(cvars.getBoolean('cl_killcam')).toBe(true);
    expect(cvars.getString('r_atmosphere')).toBe('default');
    expect(cvars.getString('r_weather')).toBe('off');
    expect(cvars.getNumber('s_ambient_volume')).toBeCloseTo(0.35, 5);

    // Validation & clamping
    expect(cvars.set('cl_killcam', '0').value).toBe(false);
    expect(cvars.toggle('cl_killcam').value).toBe(true);
    expect(cvars.set('cl_killcam', false).value).toBe(false);

    expect(cvars.set('r_atmosphere', 'dusk').ok).toBe(true);
    expect(cvars.set('r_atmosphere', 'night').value).toBe('night');
    expect(cvars.set('r_atmosphere', 'noon').value).toBe('noon');
    expect(cvars.set('r_atmosphere', 'mars_storm').ok).toBe(false);
    expect(cvars.getString('r_atmosphere')).toBe('noon');

    expect(cvars.set('r_weather', 'snow').value).toBe('snow');
    expect(cvars.set('r_weather', 'rain').value).toBe('rain');
    expect(cvars.set('r_weather', 'meteors').ok).toBe(false);
    expect(cvars.getString('r_weather')).toBe('rain');

    const clampedHigh = cvars.set('s_ambient_volume', 2.4);
    expect(clampedHigh.ok).toBe(true);
    expect(clampedHigh.clamped).toBe(true);
    expect(clampedHigh.value).toBe(1);

    const clampedLow = cvars.set('s_ambient_volume', -0.5);
    expect(clampedLow.ok).toBe(true);
    expect(clampedLow.clamped).toBe(true);
    expect(clampedLow.value).toBe(0);

    expect(cvars.set('s_ambient_volume', 0.65).value).toBeCloseTo(0.65, 5);
    expect(cvars.set('s_ambient_volume', 'loud').ok).toBe(false);

    // All 4 Wave 6 CVars auto-archive to localStorage and reload cleanly!
    expect(storage.getItem(CVAR_STORAGE_KEY)).not.toBeNull();
    const reloaded = createDefaultCvarRegistry(storage);
    expect(reloaded.getBoolean('cl_killcam')).toBe(false);
    expect(reloaded.getString('r_atmosphere')).toBe('noon');
    expect(reloaded.getString('r_weather')).toBe('rain');
    expect(reloaded.getNumber('s_ambient_volume')).toBeCloseTo(0.65, 5);
  });
});

// ============================================================================
// 2. LIVE SPECTATOR BROADCAST SUITE & 3-SECOND KILLCAM HUD
// ============================================================================

describe('Wave 6 Phase 1: SpectatorBroadcastHudController (spectatorBroadcastHud.ts)', () => {
  it('supports pure camera cycling, ?spectate=1 parsing, killcam progress, and 2/4-team roster partitioning', () => {
    expect(BROADCAST_CAMERA_MODES).toEqual(['follow_1p', 'chase_3p', 'free', 'auto_director']);
    expect(getNextBroadcastCameraMode('follow_1p')).toBe('chase_3p');
    expect(getNextBroadcastCameraMode('chase_3p')).toBe('free');
    expect(getNextBroadcastCameraMode('free')).toBe('auto_director');
    expect(getNextBroadcastCameraMode('auto_director')).toBe('follow_1p');

    expect(parseSpectateDeepLink('?spectate=1')).toBe(true);
    expect(parseSpectateDeepLink('?map=pbcup&spectate=true')).toBe(true);
    expect(parseSpectateDeepLink('?spectate=caster')).toBe(true);
    expect(parseSpectateDeepLink('?spectate=0')).toBe(false);
    expect(parseSpectateDeepLink('')).toBe(false);

    expect(formatHitZoneLabel('head')).toBe('HEAD');
    expect(formatHitZoneLabel('arm_l')).toBe('ARM');
    expect(formatHitZoneLabel('grenade')).toBe('GRENADE');
    expect(formatMarkerShortLabel('autococker')).toBe('AUTOCOCKER');
    expect(formatMarkerShortLabel('carbine')).toBe('68 CARBINE');

    const prog = computeKillcamProgress(2400, 3000);
    expect(prog.secondsText).toBe('2.4s');
    expect(prog.frac).toBeCloseTo(0.8, 3);

    const players = buildSamplePlayers();
    const part4 = partitionBroadcastRosters(players, 4, {
      1: 'red',
      2: 'blue',
      3: 'yellow',
      4: 'purple',
    });
    expect(part4.leftTeams.map((t) => t.team)).toEqual([1, 3]);
    expect(part4.rightTeams.map((t) => t.team)).toEqual([2, 4]);
    // Excludes spectators & puts alive players into [1..8] hotkey slots (p1, p4, p3, p5)
    expect(part4.hotkeySlots.map((p) => p.id)).toEqual(['p1', 'p4', 'p3', 'p5']);
  });

  it('skips duplicate ticks without losing target changes or roster shortcuts on re-entry', () => {
    const { doc, body } = createFakeDocument();
    const onJumpToPlayer = vi.fn();
    const hud = new SpectatorBroadcastHudController({ document: doc, onJumpToPlayer });
    hud.mount(body as unknown as HTMLElement);
    const state: BroadcastHudState = {
      active: true, cameraMode: 'chase_3p', tick: 42,
      followedPlayerId: 'p1', activeTeamCount: 4, players: buildSamplePlayers(),
    };
    expect(hud.update(state)).toBe(true);
    expect(hud.update(state)).toBe(false);
    const current = { ...state, followedPlayerId: 'p3' };
    expect(hud.update(current)).toBe(true);
    expect(body.querySelector('[data-player-id="p3"]')!.classList.contains('is-followed')).toBe(true);
    const before = body.querySelector('[data-player-id="p3"]');
    const players = current.players.map((p) => p.id === 'p3' ? { ...p, ammo: 77 } : p);
    hud.update({ ...current, players, tick: 43 });
    expect(body.querySelector('#dp3-sbh-hopper-text')!.textContent).toContain('77/');
    expect(body.querySelector('[data-player-id="p3"]')).toBe(before);
    hud.update(null);
    expect(hud.handleHotkey('Digit2')).toBe(false);
    hud.update(current);
    expect(hud.handleHotkey('Digit2')).toBe(true);
    expect(onJumpToPlayer).toHaveBeenLastCalledWith('p4');
    hud.destroy();
  });

  it('stays hidden with 0 DOM writes while alive, drives Broadcast controls/rosters/hotkeys & Killcam countdown, and neutralizes XSS', () => {
    // Headless safety
    const headless = new SpectatorBroadcastHudController({ document: null });
    expect(headless.mount(null)).toBeNull();
    headless.update(null);
    headless.renderKillcam(null);
    headless.destroy();

    const { doc, body, head } = createFakeDocument();
    const onPrevPlayer = vi.fn();
    const onNextPlayer = vi.fn();
    const onCycleCameraMode = vi.fn();
    const onJumpToPlayer = vi.fn();
    const onJoinMatch = vi.fn();
    const onSkipKillcam = vi.fn();
    const onToggleRosters = vi.fn();

    const hud = new SpectatorBroadcastHudController({
      document: doc,
      onPrevPlayer,
      onNextPlayer,
      onCycleCameraMode,
      onJumpToPlayer,
      onJoinMatch,
      onSkipKillcam,
      onToggleRosters,
    });

    const root = hud.mount(body as unknown as HTMLElement);
    expect(root).not.toBeNull();
    expect(head.querySelector(`#${BROADCAST_HUD_STYLE_ID}`)).not.toBeNull();

    // 1. Hidden while alive & not spectating -> strictly 0 DOM writes across 60 ticks!
    for (let i = 0; i < 60; i++) {
      expect(hud.update({ active: false, cameraMode: 'chase_3p', followedPlayerId: null, players: [] })).toBe(false);
      expect(hud.renderKillcam(null)).toBe(false);
    }
    expect(hud.getRenderCount()).toBe(0);
    expect(hud.getKillcamRenderCount()).toBe(0);
    expect(hud.isVisible()).toBe(false);

    // 2. Live Broadcast mode with 4 teams, casterClean (?spectate=1), flag badge & XSS player name
    const state: BroadcastHudState = {
      active: true,
      casterClean: true,
      cameraMode: 'chase_3p',
      followedPlayerId: 'p1',
      activeTeamCount: 4,
      teamColors: { 1: 'red', 2: 'blue', 3: 'yellow', 4: 'purple' },
      players: buildSamplePlayers(),
      canJoinMatch: true,
    };

    expect(hud.update(state)).toBe(true);
    expect(hud.isVisible()).toBe(true);
    expect(body.classList.contains(CASTER_CLEAN_BODY_CLASS)).toBe(true);
    expect(body.querySelector('#dp3-sbh-cam-pill')!.textContent).toBe('Chase 3P');
    expect(body.querySelector('#dp3-sbh-player-name')!.textContent).toBe('Blitz');
    expect(body.querySelector('#dp3-sbh-marker')!.textContent).toBe('AUTOCOCKER');
    expect(body.querySelector('#dp3-sbh-hopper-text')!.textContent).toBe('HOP 164/200');
    expect(body.querySelector('#dp3-sbh-co2-text')!.textContent).toBe('CO₂ 82%');
    expect(body.querySelector('#dp3-sbh-kdc')!.textContent).toBe('11K · 3D · 2C');

    // Left & right roster strips render 4-team cards, flag icon, and XSS name safely via textContent
    expect(body.querySelector('#dp3-sbh-roster-left')!.textContent).toContain('⚑');
    expect(body.querySelector('#dp3-sbh-roster-right')!.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(body.querySelectorAll('img').length).toBe(0);

    // Zero steady-state DOM thrash across 60 identical 180-360Hz ticks!
    const rendersAtSteady = hud.getRenderCount();
    for (let i = 0; i < 60; i++) {
      expect(hud.update(state)).toBe(false);
    }
    expect(hud.getRenderCount()).toBe(rendersAtSteady);

    // Interactive dock buttons & roster card clicks
    body.querySelector('#dp3-sbh-prev-btn')!.click();
    body.querySelector('#dp3-sbh-next-btn')!.click();
    body.querySelector('#dp3-sbh-cam-btn')!.click();
    body.querySelector('#dp3-sbh-join-btn')!.click();
    expect(onPrevPlayer).toHaveBeenCalledTimes(1);
    expect(onNextPlayer).toHaveBeenCalledTimes(1);
    expect(onCycleCameraMode).toHaveBeenCalledWith('free');
    expect(onJoinMatch).toHaveBeenCalledTimes(1);

    // Click roster card to jump directly to player p3 + hotkeys [1..8] & Space!
    body.querySelector('[data-player-id="p3"]')!.click();
    expect(onJumpToPlayer).toHaveBeenLastCalledWith('p3');

    expect(hud.handleHotkey('Digit2')).toBe(true);
    expect(onJumpToPlayer).toHaveBeenLastCalledWith('p4');
    expect(hud.handleHotkey('Space')).toBe(true);
    expect(onCycleCameraMode).toHaveBeenCalledTimes(2);

    // Collapsible roster toggle
    body.querySelector('#dp3-sbh-rosters-btn')!.click();
    expect(onToggleRosters).toHaveBeenCalledWith(true);
    expect(body.querySelector('#dp3-sbh-roster-left')!.classList.contains('dp3-sbh-hidden')).toBe(true);

    // 3. 3-Second Instant Killcam banner takes priority, shows attacker/marker/hit-zone/bar & Skip callback
    const kc: KillcamState = {
      active: true,
      remainingMs: 2400,
      durationMs: 3000,
      attackerId: 'p3',
      attackerName: '<script>evil()</script>',
      attackerTeam: 2,
      attackerTeamColor: 'blue',
      marker: 'autococker',
      hitZone: 'head',
      distanceMeters: 18,
    };
    expect(hud.renderKillcam(kc)).toBe(true);
    expect(hud.isKillcamVisible()).toBe(true);
    expect(body.querySelector('#dp3-kc-pill')!.textContent).toBe('KILLCAM • 2.4s');
    expect(body.querySelector('#dp3-kc-attacker')!.textContent).toBe('<script>evil()</script>');
    expect(body.querySelector('#dp3-kc-weapon')!.textContent).toBe('AUTOCOCKER • HEAD · 18m');
    expect(body.querySelector('#dp3-kc-bar')!.style.transform).toBe('scaleX(0.800)');
    expect(body.querySelectorAll('script').length).toBe(0);
    // Broadcast dock hides cleanly underneath active Killcam
    expect(body.querySelector('#dp3-sbh-dock')!.classList.contains('dp3-sbh-hidden')).toBe(true);

    // Zero redundant DOM writes on identical Killcam tick
    const kcRenders = hud.getKillcamRenderCount();
    expect(hud.renderKillcam(kc)).toBe(false);
    expect(hud.getKillcamRenderCount()).toBe(kcRenders);

    // Skip button & Space hotkey both trigger onSkipKillcam
    body.querySelector('#dp3-kc-skip-btn')!.click();
    expect(hud.handleHotkey('Space')).toBe(true);
    expect(onSkipKillcam).toHaveBeenCalledTimes(2);

    // Clean teardown restores body classes
    hud.destroy();
    expect(body.classList.contains(CASTER_CLEAN_BODY_CLASS)).toBe(false);
  });
});

// ============================================================================
// 3. WAVE 6 GAMEMODE HUD (KOTH / SIEGE / PONG / TDM — gamemodeHud.ts)
// ============================================================================

describe('Wave 6 Phase 1: GamemodeHudController (gamemodeHud.ts)', () => {
  it('verifies pure mode helpers, formatting, and stays strictly hidden (0 DOM writes) in classic modes', () => {
    expect(WAVE6_HUD_MODES).toEqual(['koth', 'tdm', 'siege', 'pong']);
    expect(isWave6HudMode('koth')).toBe(true);
    expect(isWave6HudMode('siege')).toBe(true);
    expect(isWave6HudMode('pong')).toBe(true);
    expect(isWave6HudMode('tdm')).toBe(true);
    expect(isWave6HudMode('ctf')).toBe(false);
    expect(isWave6HudMode('elim')).toBe(false);
    expect(isWave6HudMode('duel')).toBe(false);
    expect(isWave6HudMode('instagib')).toBe(false);

    expect(normalizeProgressFraction(0.65)).toBeCloseTo(0.65, 4);
    expect(normalizeProgressFraction(75)).toBeCloseTo(0.75, 4);
    expect(normalizeProgressFraction(150)).toBe(1);
    expect(normalizeProgressFraction(-5)).toBe(0);

    expect(formatSiegeClock(125_000)).toBe('02:05');
    expect(formatSiegeClock(9_100)).toBe('00:10');
    expect(formatSiegeClock(0)).toBe('00:00');

    expect(
      computeTdmLeadSummary({ 1: 18, 2: 14 }, { 1: 'red', 2: 'blue' }, 2).label,
    ).toBe('RED LEADS +4');
    expect(
      computeTdmLeadSummary({ 1: 12, 2: 12 }, { 1: 'red', 2: 'blue' }, 2).label,
    ).toBe('TIED AT 12');

    // Classic modes return visible=false with 0 DOM writes!
    const { doc, body, head } = createFakeDocument();
    const gmHud = new GamemodeHudController({ document: doc });
    gmHud.mount(body as unknown as HTMLElement);
    expect(head.querySelector(`#${GAMEMODE_HUD_STYLE_ID}`)).not.toBeNull();

    for (const classicMode of ['ctf', 'elim', 'duel', 'instagib']) {
      expect(gmHud.update({ mode: classicMode })).toBe(false);
    }
    expect(gmHud.isVisible()).toBe(false);
    expect(gmHud.getRenderCount()).toBe(0);
    gmHud.destroy();
  });

  it('renders KOTH hill control/contested, Siege attack/defend/breach, Pong orb/goal, and TDM lead cleanly with zero idle thrash', () => {
    const { doc, body } = createFakeDocument();
    const gmHud = new GamemodeHudController({ document: doc });
    gmHud.mount(body as unknown as HTMLElement);
    const colors = { 1: 'red', 2: 'blue' } as const;

    // 1. KOTH capturing + contested badge
    expect(
      gmHud.update({
        mode: 'koth',
        teamColors: colors,
        modeState: {
          kind: 'koth',
          scoreLimit: 60,
          hillOwnerTeam: 0,
          hillCapturingTeam: 2,
          hillCaptureProgress: 0.64,
          hillContested: false,
        },
      }),
    ).toBe(true);
    expect(gmHud.isVisible()).toBe(true);
    expect(body.querySelector('#dp3-gm-badge')!.textContent).toBe('KING OF THE HILL');
    expect(body.querySelector('#dp3-gm-primary')!.textContent).toBe('BLUE CAPTURING 64%');
    expect(body.querySelector('#dp3-gm-meta')!.textContent).toBe('FIRST TO 60');
    expect(body.querySelector('#dp3-gm-fill')!.style.transform).toBe('scaleX(0.640)');
    expect(body.querySelector('#dp3-gm-alert')!.classList.contains('dp3-gm-hidden')).toBe(true);

    // Contested state reveals pulsing CONTESTED badge
    expect(
      gmHud.update({
        mode: 'koth',
        teamColors: colors,
        modeState: {
          kind: 'koth',
          scoreLimit: 60,
          hillOwnerTeam: 1,
          hillCapturingTeam: 2,
          hillCaptureProgress: 0.5,
          hillContested: true,
        },
      }),
    ).toBe(true);
    expect(body.querySelector('#dp3-gm-alert')!.textContent).toBe('CONTESTED');
    expect(body.querySelector('#dp3-gm-alert')!.classList.contains('tone-contested')).toBe(true);

    // Zero steady-state DOM writes on identical KOTH updates!
    const renders = gmHud.getRenderCount();
    for (let i = 0; i < 30; i++) {
      expect(
        gmHud.update({
          mode: 'koth',
          teamColors: colors,
          modeState: {
            kind: 'koth',
            scoreLimit: 60,
            hillOwnerTeam: 1,
            hillCapturingTeam: 2,
            hillCaptureProgress: 0.5,
            hillContested: true,
          },
        }),
      ).toBe(false);
    }
    expect(gmHud.getRenderCount()).toBe(renders);

    // 2. Siege ATTACKING / DEFENDING + countdown clock + breach bar
    gmHud.update({
      mode: 'siege',
      teamColors: colors,
      localTeam: 1,
      modeState: {
        kind: 'siege',
        attackerTeam: 1,
        defenderTeam: 2,
        siegeTimeRemainingMs: 22_000,
        siegeBreachProgress: 0.72,
      },
    });
    expect(body.querySelector('#dp3-gm-badge')!.textContent).toBe('ATTACKING');
    expect(body.querySelector('#dp3-gm-primary')!.textContent).toBe('FORTRESS BREACH 72%');
    expect(body.querySelector('#dp3-gm-meta')!.textContent).toBe('SIEGE 00:22');
    expect(body.querySelector('#dp3-gm-alert')!.classList.contains('tone-urgent')).toBe(true);

    const defVm = buildGamemodeHudViewModel({
      mode: 'siege',
      teamColors: colors,
      localTeam: 2,
      modeState: {
        kind: 'siege',
        attackerTeam: 1,
        defenderTeam: 2,
        siegeTimeRemainingMs: 95_000,
        siegeBreachProgress: 0,
      },
    });
    expect(defVm.badgeText).toBe('DEFENDING');
    expect(defVm.showProgress).toBe(false);

    // 3. Paintball Pong orb momentum + GOAL! flash banner
    gmHud.update({
      mode: 'pong',
      teamColors: colors,
      modeState: {
        kind: 'pong',
        scoreLimit: 5,
        pongLastTouchTeam: 2,
        pongOrbSpeed: 1240,
        pongGoalTeam: 2,
        pongGoalFlashMs: 1600,
      },
    });
    expect(body.querySelector('#dp3-gm-badge')!.textContent).toBe('PAINTBALL PONG');
    expect(body.querySelector('#dp3-gm-primary')!.textContent).toBe('ORB: BLUE · 1240 u/s');
    expect(body.querySelector('#dp3-gm-meta')!.textContent).toBe('FIRST TO 5');
    expect(body.querySelector('#dp3-gm-alert')!.textContent).toBe('GOAL! BLUE');
    expect(body.querySelector('#dp3-gm-alert')!.classList.contains('tone-goal')).toBe(true);

    // 4. TDM compact lead indicator
    gmHud.update({
      mode: 'tdm',
      teamColors: colors,
      scores: { 1: 19, 2: 14 },
      modeState: { kind: 'tdm', scoreLimit: 25 },
    });
    expect(body.querySelector('#dp3-gm-badge')!.textContent).toBe('TEAM DEATHMATCH');
    expect(body.querySelector('#dp3-gm-primary')!.textContent).toBe('RED LEADS +5');
    expect(body.querySelector('#dp3-gm-meta')!.textContent).toBe('FIRST TO 25');

    // Switching back to CTF hides cleanly
    expect(gmHud.update({ mode: 'ctf' })).toBe(true);
    expect(gmHud.isVisible()).toBe(false);
    expect(gmHud.update({ mode: 'ctf' })).toBe(false);
    gmHud.destroy();
  });
});

// ============================================================================
// 4. PUBLIC OPEN-SOURCE, XSS, ZERO-BLUR & WEBGPU HYGIENE GUARDRAILS
// ============================================================================

describe('Wave 6 Phase 1: Open-Source, XSS, Zero-Backdrop-Filter & WebGPU Hygiene', () => {
  it('enforces zero personal paths, zero HTML string sinks, zero backdrop-filter, and zero bare three imports', () => {
    const files = [
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'console', 'cvarRegistry.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'spectatorBroadcastHud.ts'),
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'gamemodeHud.ts'),
    ];

    const personalPathRe = /(?:[A-Za-z]:\\Users\\|\/Users\/|\/home\/[a-z0-9_-]+\/)/i;
    const unsafeDomRe = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
    const backdropRe = /backdrop-filter/i;
    const bareThreeRe = /from\s+['"]three['"]/;

    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(REPO_ROOT, file);
      expect(personalPathRe.test(src), `${rel} must not contain personal paths`).toBe(false);
      expect(unsafeDomRe.test(src), `${rel} must be strictly textContent-only`).toBe(false);
      expect(backdropRe.test(src), `${rel} must not contain backdrop-filter`).toBe(false);
      expect(bareThreeRe.test(src), `${rel} must not import bare 'three'`).toBe(false);
    }
  });
});

// ============================================================================
// 5. WAVE 6 PHASE 4b REGRESSION GUARDS (P0 switch_map, P1 mode switch, P3 HUD)
// ============================================================================

describe('Wave 6 Phase 4b: switch_map Pipeline Guard, Same-Map Mode Switch & Roster Spacing', () => {
  it('clears top-left HUD/sparkline and top-right 4-line killfeed with Broadcast roster top offset >= 168px', () => {
    const hudSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'ui', 'spectatorBroadcastHud.ts'),
      'utf8',
    );
    const match = hudSrc.match(/\.dp3-sbh-roster\s*\{[^}]*top:\s*(\d+)px;/);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBeGreaterThanOrEqual(168);
  });

  it('guards live switch_map compilation, schedules rAF at top of frameLoop, and supports same-map gamemode switch', () => {
    const mainSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'apps', 'client', 'src', 'main.ts'),
      'utf8',
    );

    // P0: frameLoop schedules rAF immediately before any render work, and wraps engine.render safely
    const frameLoopMatch = mainSrc.match(
      /private frameLoop\(nowPerfMs: number\): void \{\s*(?:\/\/[^\n]*\n\s*)*requestAnimationFrame\(\(t\) => this\.frameLoop\(t\)\);/,
    );
    expect(frameLoopMatch).not.toBeNull();
    expect(mainSrc).toContain('private mapLoadingInProgress = false;');
    expect(mainSrc).toContain('if (loadingOpaque || this.mapLoadingInProgress)');
    expect(mainSrc).toContain('built.group.visible = false;');
    expect(mainSrc).toContain('private renderEngineSafe(nowPerfMs: number): boolean');

    // P1: same-map gamemode switch via ACTIVE card + meta never clobbers open lobby mode choice
    expect(mainSrc).toContain('this.selectedMode !== this.getCurrentRoomMode()');
    expect(mainSrc).toContain('private dispatchRoomMapOrModeSwitch(mapName: string, mode: GameMode): void');
    expect(mainSrc).toContain('if (modeChangedOnServer || this.lobbyEl.classList.contains(\'hidden\'))');
  });
});
