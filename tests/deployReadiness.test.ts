import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { BspCollider, MASK_PLAYERSOLID, parseBsp } from '../packages/bsp/src/index.js';

const ROOT = process.cwd();
const PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(ROOT, '../DP3/DP3-RTX-main/Q2RTX/pball');

const FEATURED_10_MAPS = [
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

const SECRET_RE = /(sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z\-_]{30,}|xai-[A-Za-z0-9]{20,}|BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY)/;

describe('Lane H: play.er33t.com deploy-readiness & container hygiene', () => {
  it('verifies Dockerfile multi-stage Node 24 build, non-root user, healthcheck, and zero retail assets/secrets', () => {
    const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');

    expect(dockerfile).toMatch(/FROM\s+node:24-slim\s+AS\s+builder/i);
    expect(dockerfile).toMatch(/FROM\s+node:24-slim\s+AS\s+runtime/i);
    expect(dockerfile).toMatch(/RUN\s+npm run typecheck\s*&&\s*npm run build/);
    expect(dockerfile).toMatch(/^\s*USER\s+node\s*$/m);
    expect(dockerfile).toMatch(/\/data\/pball/);
    expect(dockerfile).toMatch(/HEALTHCHECK[\s\S]*\/api\/health/);

    // Must never COPY retail DP2 asset directories or .env files into the image
    expect(dockerfile).not.toMatch(/^\s*COPY\s+[^\n]*(pball|\.bsp|\.tga|\.wal|\.md3|\.env)/im);
    expect(dockerfile).not.toMatch(SECRET_RE);
  });

  it('verifies docker-compose.yml loopback binding, :ro pball mount, hardening, healthcheck, and zero secrets', () => {
    const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');

    expect(compose).toMatch(/127\.0\.0\.1:\$\{DP3_PORT:-27950\}:27950/);
    expect(compose).toMatch(/DP3_PBALL_DIR[^"\n]*:\/data\/pball:ro/);
    expect(compose).toMatch(/DP3_HOST:\s*0\.0\.0\.0/);
    expect(compose).toMatch(/DP3_PORT:\s*"?27950"?/);
    expect(compose).toMatch(/DP3_PBALL_DIR:\s*\/data\/pball/);
    expect(compose).toMatch(/read_only:\s*true/);
    expect(compose).toMatch(/no-new-privileges:true/);
    expect(compose).toMatch(/cap_drop:\s*\n\s*-\s*ALL/);
    expect(compose).toMatch(/restart:\s*unless-stopped/);
    expect(compose).toMatch(/healthcheck:[\s\S]*\/api\/health/);
    expect(compose).toMatch(/resources:[\s\S]*limits:/);
    expect(compose).not.toMatch(SECRET_RE);
  });

  it('verifies hardened systemd unit (deploy/dp3-web.service) with Node 24 path and ReadOnlyPaths', () => {
    const unit = fs.readFileSync(path.join(ROOT, 'deploy/dp3-web.service'), 'utf8');

    expect(unit).toContain('/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node');
    expect(unit).toContain('WorkingDirectory=/home/ubuntu/dp3-web');
    expect(unit).toContain('EnvironmentFile=-/home/ubuntu/dp3-web/.env');
    expect(unit).toContain('ProtectSystem=strict');
    expect(unit).toContain('NoNewPrivileges=true');
    expect(unit).toMatch(/ReadOnlyPaths=.*\/home\/ubuntu\/dp3-data\/pball/);
    expect(unit).toContain('Restart=always');
    expect(unit).not.toMatch(SECRET_RE);
  });

  it('verifies Apache 2.4 vhost (deploy/play.er33t.com.apache.conf) WSS, API, assets, immutable cache, & WebGPU headers', () => {
    const conf = fs.readFileSync(path.join(ROOT, 'deploy/play.er33t.com.apache.conf'), 'utf8');

    expect(conf).toContain('ServerName play.er33t.com');
    expect(conf).toMatch(/Protocols\s+h2/);
    expect(conf).toContain('ProxyPass /ws ws://127.0.0.1:27950/ws');
    expect(conf).toContain('ProxyPass /api/ http://127.0.0.1:27950/api/');
    expect(conf).toContain('ProxyPass /assets/pball/ http://127.0.0.1:27950/assets/pball/');
    expect(conf).toContain('Alias /.cache/pbr /home/ubuntu/dp3-web/.cache/pbr');
    expect(conf).toMatch(/max-age=31536000,\s*immutable/);
    expect(conf).toContain("worker-src 'self' blob:");
    expect(conf).toContain('wss://play.er33t.com');
    expect(conf).toMatch(/WebTransport/i);
    expect(conf).not.toMatch(SECRET_RE);
  });

  it('verifies operator runbook (deploy/DEPLOY-PLAY-ER33T.md) covers HTTPS git, bakers, and AlexAI !dp3 contract', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'deploy/DEPLOY-PLAY-ER33T.md'), 'utf8');

    expect(doc).toContain('https://github.com/eR33t-Gaming/dp3-web.git');
    expect(doc).toContain('bake-char-atlas.mjs');
    expect(doc).toContain('bake-pbr-cache.mjs');
    expect(doc).toContain('!dp3');
    expect(doc).toContain('/api/rooms');
    expect(doc).not.toMatch(SECRET_RE);
  });
});

describe('Lane H & Round 6 Lane I: 10/10 Featured DP2 Corpus Audit, func_plat Exclusion & Live Smoke Scripts', () => {
  it('enforces 10/10 PASS, 0 WARN, 0 FAIL, 0 startsolid spawns, and 0 missing textures in deploy/10MAP-AUDIT.md', () => {
    const auditMd = fs.readFileSync(path.join(ROOT, 'deploy/10MAP-AUDIT.md'), 'utf8');

    for (const mapName of FEATURED_10_MAPS) {
      expect(auditMd, `missing map ${mapName} in 10MAP-AUDIT.md`).toContain(`\`${mapName}\``);
    }

    const jsonMatch = auditMd.match(/```json\s*([\s\S]*?)\s*```/);
    expect(jsonMatch, 'embedded JSON summary missing in 10MAP-AUDIT.md').not.toBeNull();

    const summary = JSON.parse(jsonMatch![1]) as {
      version: number;
      overallStatus: string;
      passCount: number;
      warnCount: number;
      failCount: number;
      totalNanOrVoid: number;
      maps: Array<{
        name: string;
        status: string;
        spawns: { rawStartSolid: number; settledStartSolid: number };
        textures: { missingTextures: string[] };
        nav: { components: number; mainComponentPct: number };
      }>;
    };

    expect(summary.version).toBe(1);
    expect(summary.overallStatus).toBe('PASS');
    expect(summary.passCount).toBe(10);
    expect(summary.warnCount).toBe(0);
    expect(summary.failCount).toBe(0);
    expect(summary.totalNanOrVoid).toBe(0);
    expect(summary.maps.length).toBe(10);

    const auditedNames = new Set(summary.maps.map((m) => m.name));
    for (const mapName of FEATURED_10_MAPS) {
      expect(auditedNames.has(mapName), `JSON summary missing ${mapName}`).toBe(true);
    }
    for (const m of summary.maps) {
      expect(m.status, `${m.name} status`).toBe('PASS');
      expect(m.textures.missingTextures.length, `${m.name} missing textures`).toBe(0);
      expect(m.spawns.rawStartSolid, `${m.name} rawStartSolid`).toBe(0);
      expect(m.spawns.settledStartSolid, `${m.name} settledStartSolid`).toBe(0);
      expect(m.nav.components, `${m.name} nav components`).toBe(1);
      expect(m.nav.mainComponentPct, `${m.name} mainComponentPct`).toBe(100);
    }
  });

  it('excludes func_plat brushes from static solid world collision while preserving func_plat entities & submodels', () => {
    const platFixtures = [
      { map: 'concrete', expectedMinPlats: 4 },
      { map: '2fort5', expectedMinPlats: 2 },
      { map: 'badlands', expectedMinPlats: 10 },
    ];

    for (const { map: mapName, expectedMinPlats } of platFixtures) {
      const bspPath = path.join(PBALL_DIR, 'maps', `${mapName}.bsp`);
      if (!fs.existsSync(bspPath)) continue;

      const parsed = parseBsp(new Uint8Array(fs.readFileSync(bspPath)), mapName);
      const platEnts = parsed.entities.filter((e) => e.classname === 'func_plat');
      expect(platEnts.length, `${mapName} func_plat entities`).toBeGreaterThanOrEqual(expectedMinPlats);

      const collider = new BspCollider(parsed);
      let checkedPlats = 0;

      for (const ent of platEnts) {
        expect(ent.modelIndex, `${mapName} func_plat modelIndex`).toBeDefined();
        const sm = parsed.submodels[ent.modelIndex!];
        expect(sm, `${mapName} func_plat submodel *${ent.modelIndex}`).toBeDefined();
        expect(sm.numFaces).toBeGreaterThan(0);

        // Probe exact center of the static top-position func_plat AABB:
        // Must NOT hit a frozen static ghost brush inside static BspCollider!
        const cx = (sm.mins[0] + sm.maxs[0]) * 0.5;
        const cy = (sm.mins[1] + sm.maxs[1]) * 0.5;
        const cz = (sm.mins[2] + sm.maxs[2]) * 0.5;
        const tr = collider.traceBox(
          [-1, -1, -1],
          [1, 1, 1],
          [cx, cy, cz],
          [cx, cy, cz],
          MASK_PLAYERSOLID,
        );
        expect(tr.startsolid, `${mapName} static ghost brush at func_plat *${ent.modelIndex}`).toBe(false);
        checkedPlats++;
      }
      expect(checkedPlats).toBeGreaterThanOrEqual(expectedMinPlats);
    }
  });

  it('runs scripts/verify-deploy-readiness.mjs against compiled dist artifacts cleanly (exit 0)', () => {
    const out = execFileSync(process.execPath, ['scripts/verify-deploy-readiness.mjs'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 25_000,
    });
    const res = JSON.parse(out) as {
      ok: boolean;
      mapCount: number;
      http: {
        health: number;
        rooms: number;
        maps: number;
        traversalRawStatus: number;
        traversalEncodedStatus: number;
      };
      ws: {
        binarySnapBytes: number;
        joinedOccupancy: string;
        backfillOccupancy: string;
      };
    };
    expect(res.ok).toBe(true);
    expect(res.mapCount).toBeGreaterThanOrEqual(1);
    expect(res.http.health).toBe(200);
    expect(res.http.rooms).toBe(200);
    expect(res.http.maps).toBe(200);
    expect(res.http.traversalRawStatus).toBe(404);
    expect(res.http.traversalEncodedStatus).toBe(404);
    expect(res.ws.binarySnapBytes).toBeGreaterThan(50);
    expect(res.ws.joinedOccupancy).toBe('1H/7B');
    expect(res.ws.backfillOccupancy).toBe('0H/8B');
  }, 30_000);

  it('runs scripts/qa-10maps.mjs cleanly (exit 0)', () => {
    const out = execFileSync(process.execPath, ['--import', 'tsx', 'scripts/qa-10maps.mjs'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(out).toMatch(/pbcup/i);
    expect(out).toMatch(/builtin_speedball/i);
  }, 65_000);
});
