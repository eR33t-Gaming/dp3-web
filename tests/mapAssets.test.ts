import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MapRepository, formatDemoDisplayName, resolveSky } from '../apps/server/src/mapRepo.js';
import { SoundEngine } from '../apps/client/src/audio/soundEngine.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function skyInventory() {
  const files = new Set<string>();
  vi.spyOn(fs, 'existsSync').mockImplementation(file => files.has(String(file)));
  return (name: string, ext: string, skip = '') => {
    for (const face of ['lf', 'rt', 'ft', 'bk', 'up', 'dn']) {
      if (face !== skip) files.add(path.join('mount', 'env', name + face + ext));
    }
  };
}

describe('map loading', () => {
  it('prefers the actual look pack over the map name and ignores commented-out execs', () => {
    const add = skyInventory();
    add('dp3sky_demo_a', '.tga');
    add('dp3sky_fields_b', '.tga');
    add('pbsky3', '.jpg');
    const look = '// exec dp3sky_demo_a.cfg\nif ${dp3_look} != 0 then exec dp3sky_fields_b.cfg';
    expect(resolveSky('mount', 'demo', 'pbsky3', look)).toEqual({ sky: 'dp3sky_fields_b', ext: '.tga' });
    expect(resolveSky('mount', 'demo', 'pbsky3', 'sky "pbsky3"\n' + look))
      .toEqual({ sky: 'pbsky3', ext: '.jpg' });
  });

  it('selects a complete cube in one format or the procedural sky', () => {
    const add = skyInventory();
    add('dp3sky_fields_a', '.tga', 'dn');
    add('pbsky3', '.tga', 'lf');
    const choose = () => resolveSky('mount', 'airtime', 'pbsky3', 'exec dp3sky_fields_a.cfg');
    expect(choose()).toEqual({ sky: 'dusk', ext: null });
    add('pbsky3', '.jpg');
    expect(choose()).toEqual({ sky: 'pbsky3', ext: '.jpg' });
  });

  it('sends the parsed map’s entity overlay to the acoustic worker once', () => {
    const post = vi.fn();
    vi.stubGlobal('Worker', class { postMessage = post; terminate() {} });
    const engine = new SoundEngine();
    engine.setMapAmbience('midnight', 'entity text');
    engine.setMapAmbience('midnight', 'entity text');
    expect(post).toHaveBeenCalledOnce();
    expect(post).toHaveBeenCalledWith({ name: 'midnight', entityOverlay: 'entity text' });
    engine.setMapAmbience('airtime');
    expect(post).toHaveBeenLastCalledWith('airtime');
  });

  it('advertises only mounted assets and keeps the built-in map independent', () => {
    const repo = new MapRepository();
    const maps = repo.listCatalog();
    expect(maps.find(m => m.source === 'builtin')).toMatchObject({ recommendedSky: 'dusk' });
    for (const map of maps.filter(m => m.source === 'bsp')) {
      const assets = map.assets!;
      expect(assets.entityOverlay).toBe(map.name !== 'castle1' &&
        !!repo.resolveSafeAssetPath('maps/ent/' + map.name + '.ent'));
      for (const file of assets.retailTextures) expect(repo.resolveSafeAssetPath('textures/' + file)).toBeTruthy();
      if (!assets.skyExtension) continue;
      for (const face of ['lf', 'rt', 'ft', 'bk', 'up', 'dn']) {
        expect(repo.resolveSafeAssetPath('env/' + map.recommendedSky + face + assets.skyExtension)).toBeTruthy();
      }
    }
  });

  it('keeps config files and unrelated overrides private', () => {
    const repo = new MapRepository();
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true } as fs.Stats);
    for (const file of ['dp3sky_fields_a.cfg', 'overrides/example.cfg', 'overrides/test.tga', 'overrides/sub/test_n.tga']) {
      expect(repo.resolveSafeAssetPath(file)).toBeNull();
    }
    if (repo.pballDir) expect(repo.resolveSafeAssetPath('overrides/water7_n.tga')).toBeTruthy();
  });

  it('enforces strict players/, models/, and demos/ allowlist & traversal hygiene offline', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-maprepo-'));
    try {
      const writeFixture = (rel: string, content: string | Buffer = 'ok') => {
        const full = path.join(tmpRoot, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      };

      // Required maps dir so MapRepository recognizes tmpRoot as mounted
      writeFixture('maps/pbcup.bsp', 'IBSP');

      // Allowed assets across players/male/*.iqm, models/weapons/v_*, models/items/**, models/props/**, demos/*.dm2
      const allowedFiles = [
        'players/male/tris.iqm',
        'players/male/default_face.png',
        'players/male/defaultb_jersey.jpg',
        'players/male/defaultb_lens.tga',
        'models/weapons/v_autoc/tris.md3',
        'models/weapons/v_autoc/skin.png',
        'models/weapons/v_autoc/skin.pcx',
        'models/weapons/v_pgp/dp3_body_base.tga',
        'models/weapons/g_autoc/tris.md3',
        'models/weapons/g_pgp/w_pgp.md3',
        'models/items/hopper/tris.md3',
        'models/items/barrel/tris.md3',
        'models/items/co2/12oz/tris.md3',
        'models/items/flag/tris.md2',
        'models/items/flag/skin0.pcx',
        'models/items/grenades/paint/air.md2',
        'models/props/crate/tris.md3',
        'demos/match_01.dm2',
        'demos/match_02.dp3demo',
        'overrides/water7_n.tga',
      ];
      for (const rel of allowedFiles) writeFixture(rel);

      // Disallowed files (must NEVER be served even if present on disk!)
      const blockedFiles = [
        'autoexec.cfg',
        'configs/default.cfg',
        'demos/.democache',
        'demos/match.mvd2',
        'demos/leak.cfg',
        'demos/sub/nested.dm2',
        'players/male/tris.iqm.disabled',
        'players/male/tris.iqm.bak',
        'players/male/secret.cfg',
        'models/weapons/v_pgp/tris.md3.bak',
        'models/props/bad.dll',
        'models/props/bad.exe',
        'models/props/bad.cfg',
      ];
      for (const rel of blockedFiles) writeFixture(rel);

      const repo = new MapRepository(tmpRoot);
      expect(repo.pballDir).toBe(tmpRoot);

      for (const rel of allowedFiles) {
        expect(repo.resolveSafeAssetPath(rel), `expected allow for ${rel}`).toBe(path.resolve(tmpRoot, rel));
      }
      for (const rel of blockedFiles) {
        expect(repo.resolveSafeAssetPath(rel), `expected block for ${rel}`).toBeNull();
      }

      // Path traversal, backslash, null-byte, and malformed encoding probes
      const traversalProbes = [
        '../package.json',
        'demos/../autoexec.cfg',
        'demos/%2e%2e/autoexec.cfg',
        'players/../../etc/passwd',
        'models\\weapons\\v_autoc\\tris.md3',
        'demos/match_01.dm2\0.txt',
        '%E0%A4%A',
      ];
      for (const probe of traversalProbes) {
        expect(repo.resolveSafeAssetPath(probe), `expected traversal block for ${probe}`).toBeNull();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('lists mounted .dm2/.dp3demo replays cleanly with mapName hints and returns [] when unmounted', () => {
    // 1. Unmounted / standalone mode returns [] cleanly
    const standalone = new MapRepository(path.join(os.tmpdir(), 'dp3-nonexistent-mount-' + Date.now()));
    // Only assert empty when no fallback candidate was matched; simulate unmounted via property spy
    const unmounted = Object.create(MapRepository.prototype) as MapRepository;
    Object.defineProperty(unmounted, 'pballDir', { value: null });
    expect(unmounted.listDemos()).toEqual([]);
    expect(unmounted.resolveDemoPath('reel1.dm2')).toBeNull();
    expect(standalone).toBeDefined();

    // 2. Temp fixture directory with synthetic .dm2, DP3D .dp3demo, empty file, dotfile, .cfg, and nested dir
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-demos-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'maps'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'demos', 'nested'), { recursive: true });

      // Synthetic Protocol-34 .dm2 with embedded `maps/pbcup.bsp` configstring
      const dm2Buf = Buffer.concat([
        Buffer.from([0x28, 0x00, 0x00, 0x00, 0x0c, 0x22, 0x00, 0x00, 0x00]),
        Buffer.from('pball\0maps/pbcup.bsp\0', 'latin1'),
      ]);
      fs.writeFileSync(path.join(tmpRoot, 'demos', 'alpha_match.dm2'), dm2Buf);

      // Synthetic DP3D .dp3demo with JSON header
      const headerJson = Buffer.from(JSON.stringify({ mapName: 'castle1', mode: 'ctf' }), 'utf8');
      const dp3Buf = Buffer.alloc(12 + headerJson.length);
      dp3Buf.write('DP3D', 0, 'ascii');
      dp3Buf.writeUInt32LE(1, 4);
      dp3Buf.writeUInt32LE(headerJson.length, 8);
      headerJson.copy(dp3Buf, 12);
      fs.writeFileSync(path.join(tmpRoot, 'demos', 'beta_match.dp3demo'), dp3Buf);

      // Noise / invalid files that MUST be ignored by listDemos() and rejected by resolveDemoPath()
      fs.writeFileSync(path.join(tmpRoot, 'demos', '.democache'), 'cache');
      fs.writeFileSync(path.join(tmpRoot, 'demos', 'zero_bytes.dm2'), Buffer.alloc(0));
      fs.writeFileSync(path.join(tmpRoot, 'demos', 'server.cfg'), 'set rcon 1');
      fs.writeFileSync(path.join(tmpRoot, 'demos', 'match.mvd2'), 'mvd2');
      fs.writeFileSync(path.join(tmpRoot, 'demos', 'nested', 'hidden.dm2'), dm2Buf);

      const repo = new MapRepository(tmpRoot);
      const demos = repo.listDemos();
      expect(demos.map((d) => d.filename)).toEqual(['alpha_match.dm2', 'beta_match.dp3demo']);

      expect(demos[0]).toMatchObject({
        id: 'alpha_match.dm2',
        filename: 'alpha_match.dm2',
        name: 'Alpha Match',
        mapName: 'pbcup',
        sizeBytes: dm2Buf.length,
        format: 'dm2',
        url: '/assets/pball/demos/alpha_match.dm2',
      });
      expect(Date.parse(demos[0].modifiedIso)).not.toBeNaN();

      expect(demos[1]).toMatchObject({
        id: 'beta_match.dp3demo',
        filename: 'beta_match.dp3demo',
        name: 'Beta Match',
        mapName: 'castle1',
        sizeBytes: dp3Buf.length,
        format: 'dp3demo',
        url: '/assets/pball/demos/beta_match.dp3demo',
      });

      expect(repo.resolveDemoPath('alpha_match.dm2')).toBe(path.resolve(tmpRoot, 'demos', 'alpha_match.dm2'));
      expect(repo.resolveDemoPath('beta_match.dp3demo')).toBe(path.resolve(tmpRoot, 'demos', 'beta_match.dp3demo'));
      expect(repo.resolveDemoPath('.democache')).toBeNull();
      expect(repo.resolveDemoPath('server.cfg')).toBeNull();
      expect(repo.resolveDemoPath('match.mvd2')).toBeNull();
      expect(repo.resolveDemoPath('nested/hidden.dm2')).toBeNull();
      expect(repo.resolveDemoPath('../autoexec.cfg')).toBeNull();
      expect(repo.resolveDemoPath('..\\autoexec.cfg')).toBeNull();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resolves mounted IQM/v_*/items/demos assets cleanly when local pball is mounted', () => {
    const repo = new MapRepository();
    if (!repo.pballDir) return;

    const mountedCandidates = [
      'players/male/tris.iqm',
      'players/male/default_face.png',
      'models/weapons/v_autoc/tris.md3',
      'models/items/barrel/tris.md3',
    ];
    for (const rel of mountedCandidates) {
      if (fs.existsSync(path.join(repo.pballDir, rel))) {
        expect(repo.resolveSafeAssetPath(rel), `mounted ${rel}`).toBeTruthy();
      }
    }

    const demos = repo.listDemos();
    for (const demo of demos) {
      expect(demo.id).toBe(demo.filename);
      expect(demo.url).toBe(`/assets/pball/demos/${demo.filename}`);
      expect(demo.sizeBytes).toBeGreaterThan(0);
      expect(repo.resolveDemoPath(demo.filename)).toBeTruthy();
      expect(repo.resolveSafeAssetPath(`demos/${demo.filename}`)).toBeTruthy();
    }
  });

  it('catalogs shazam44 & kaos (4-team CTF) and italy (func_breakable) with resolved skies and retail textures', () => {
    const repo = new MapRepository();
    if (!repo.pballDir) return;

    const catalog = repo.listCatalog();
    const byName = new Map(catalog.map((m) => [m.name, m]));

    for (const name of ['shazam44', 'kaos'] as const) {
      if (!fs.existsSync(path.join(repo.pballDir, 'maps', `${name}.bsp`))) continue;
      const entry = byName.get(name);
      expect(entry, `${name} in catalog`).toBeDefined();
      expect(entry!.source).toBe('bsp');
      expect(entry!.activeTeamCount).toBe(4);
      expect(entry!.teamColors[3]).toBeDefined();
      expect(entry!.teamColors[4]).toBeDefined();
      expect(entry!.recommendedSky).toBeTruthy();
      expect(entry!.assets?.retailTextures.length).toBeGreaterThan(0);
      for (const file of entry!.assets!.retailTextures) {
        expect(repo.resolveSafeAssetPath('textures/' + file), `${name} texture ${file}`).toBeTruthy();
      }
      if (entry!.assets?.skyExtension) {
        for (const face of ['lf', 'rt', 'ft', 'bk', 'up', 'dn']) {
          expect(
            repo.resolveSafeAssetPath('env/' + entry!.recommendedSky + face + entry!.assets.skyExtension),
            `${name} sky ${face}`,
          ).toBeTruthy();
        }
      }
    }

    if (fs.existsSync(path.join(repo.pballDir, 'maps', 'italy.bsp'))) {
      const italyEntry = byName.get('italy');
      expect(italyEntry, 'italy in catalog').toBeDefined();
      expect(italyEntry!.source).toBe('bsp');
      expect(italyEntry!.activeTeamCount ?? 2).toBe(2);
      expect(italyEntry!.recommendedSky).toBeTruthy();
      expect(italyEntry!.assets?.retailTextures.length).toBeGreaterThan(0);
      for (const file of italyEntry!.assets!.retailTextures) {
        expect(repo.resolveSafeAssetPath('textures/' + file), `italy texture ${file}`).toBeTruthy();
      }
      if (italyEntry!.assets?.skyExtension) {
        for (const face of ['lf', 'rt', 'ft', 'bk', 'up', 'dn']) {
          expect(
            repo.resolveSafeAssetPath('env/' + italyEntry!.recommendedSky + face + italyEntry!.assets.skyExtension),
            `italy sky ${face}`,
          ).toBeTruthy();
        }
      }
      const italyMap = repo.getMap('italy');
      expect(italyMap.breakables?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it('sorts classic match reels first in natural order and formats human-friendly labels', () => {
    expect(formatDemoDisplayName('reel1_dop_vs_er33t_m1.dm2')).toBe('Reel 1: dOp vs eR33t (M1)');
    expect(formatDemoDisplayName('reel2_dop_vs_er33t_m3.dm2')).toBe('Reel 2: dOp vs eR33t (M3)');
    expect(formatDemoDisplayName('reel3_er33t_vs_dop.dm2')).toBe('Reel 3: eR33t vs dOp');
    expect(formatDemoDisplayName('dp3_golden_pbcup_20260721-175237.dm2')).toBe(
      'DP3 Golden PBCUP 20260721-175237',
    );

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dp3-reels-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'maps'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'demos'), { recursive: true });
      const stub = Buffer.from('maps/pbcup.bsp\0', 'latin1');
      for (const f of [
        '7-8-test.dm2',
        'dp3_golden_pbcup_20260721-175237.dm2',
        'reel10_dop_vs_er33t.dm2',
        'reel2_dop_vs_er33t_m3.dm2',
        'reel3_er33t_vs_dop.dm2',
        'reel1_dop_vs_er33t_m1.dm2',
      ]) {
        fs.writeFileSync(path.join(tmpRoot, 'demos', f), stub);
      }

      const repo = new MapRepository(tmpRoot);
      const demos = repo.listDemos();
      expect(demos.map((d) => d.filename)).toEqual([
        'reel1_dop_vs_er33t_m1.dm2',
        'reel2_dop_vs_er33t_m3.dm2',
        'reel3_er33t_vs_dop.dm2',
        'reel10_dop_vs_er33t.dm2',
        '7-8-test.dm2',
        'dp3_golden_pbcup_20260721-175237.dm2',
      ]);
      expect(demos[0].name).toBe('Reel 1: dOp vs eR33t (M1)');
      expect(demos[1].name).toBe('Reel 2: dOp vs eR33t (M3)');
      expect(demos[2].name).toBe('Reel 3: eR33t vs dOp');
      expect(demos[0].id).toBe('reel1_dop_vs_er33t_m1.dm2');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
