import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { buildBuiltinSpeedballMap, parseBsp } from '../packages/bsp/src/index.js';
import { MapRepository } from '../apps/server/src/mapRepo.js';
import { createDp3Server } from '../apps/server/src/index.js';
import {
  Q2_PALETTE_RGB,
  WAL_HEADER_SIZE,
  decodeWal,
  extractPcxPalette,
} from '../apps/client/src/render/walDecoder.js';
import {
  MARKER_MD3_ASSETS,
  MD3_VERSION,
  parseMd3,
} from '../apps/client/src/render/md3Loader.js';
import {
  createWorldMaterial,
  setWorldShaderQuality,
} from '../apps/client/src/render/worldMaterials.js';

const PBALL_DIR =
  process.env.DP3_PBALL_DIR || path.resolve(process.cwd(), '../DP3/DP3-RTX-main/Q2RTX/pball');
const HAS_PBALL = fs.existsSync(path.join(PBALL_DIR, 'maps', 'pbcup.bsp'));

function makeSyntheticWal(width: number, height: number, fillIndex: number): Uint8Array {
  const m0 = width * height;
  const m1 = Math.max(1, width >> 1) * Math.max(1, height >> 1);
  const m2 = Math.max(1, width >> 2) * Math.max(1, height >> 2);
  const m3 = Math.max(1, width >> 3) * Math.max(1, height >> 3);
  const total = WAL_HEADER_SIZE + m0 + m1 + m2 + m3;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  const name = 'pball/test_wal';
  for (let i = 0; i < name.length; i++) buf[i] = name.charCodeAt(i);
  dv.setUint32(32, width, true);
  dv.setUint32(36, height, true);
  let off = WAL_HEADER_SIZE;
  dv.setUint32(40, off, true);
  buf.fill(fillIndex, off, off + m0);
  off += m0;
  dv.setUint32(44, off, true);
  buf.fill(fillIndex, off, off + m1);
  off += m1;
  dv.setUint32(48, off, true);
  buf.fill(fillIndex, off, off + m2);
  off += m2;
  dv.setUint32(52, off, true);
  buf.fill(fillIndex, off, off + m3);
  return buf;
}

describe('Round 4 SoTA: IBSP v38 Lump 7 lightmaps', () => {
  it('keeps builtin_speedball cleanly unlit for vertex-AO fallback', () => {
    const map = buildBuiltinSpeedballMap();
    expect(map.litFaceCount ?? 0).toBe(0);
    expect(map.faces.every((f) => f.lightmapRgb === undefined)).toBe(true);
  });

  it('extracts valid Lump 7 RGB lightmap slices across pbcup, blitz, castle1, and midnight2', () => {
    if (!HAS_PBALL) return;

    for (const mapName of ['pbcup', 'blitz', 'castle1', 'midnight2']) {
      const bspPath = path.join(PBALL_DIR, 'maps', `${mapName}.bsp`);
      const map = parseBsp(new Uint8Array(fs.readFileSync(bspPath)), mapName);

      expect(map.lightingLump).toBeDefined();
      expect(map.lightingLump!.byteLength).toBeGreaterThan(10_000);
      expect(map.litFaceCount ?? 0).toBeGreaterThan(1000);

      let checkedLit = 0;
      for (const face of map.faces) {
        if (!face.lightmapRgb) continue;
        expect(face.lightOffset).toBeGreaterThanOrEqual(0);
        expect(face.lightmapMin).toBeDefined();
        expect(face.lightmapExtents).toBeDefined();
        const [w, h] = face.lightmapExtents!;
        expect(w).toBeGreaterThanOrEqual(1);
        expect(h).toBeGreaterThanOrEqual(1);
        expect(face.lightmapRgb.byteLength).toBe(w * h * 3);
        checkedLit++;
      }
      expect(checkedLit).toBe(map.litFaceCount);
    }
  });
});

describe('Round 4 SoTA: Quake 2 .wal decoder & embedded Q2 palette', () => {
  it('decodes synthetic WAL buffers across mip levels and rejects invalid inputs', () => {
    const wal = makeSyntheticWal(16, 16, 15); // index 15 is near-white (0xfd,0xfd,0xfd)
    const mip0 = decodeWal(wal, { mipLevel: 0 });
    expect(mip0.name).toBe('pball/test_wal');
    expect(mip0.width).toBe(16);
    expect(mip0.height).toBe(16);
    expect(mip0.data.byteLength).toBe(16 * 16 * 4);
    expect(mip0.data[0]).toBe(Q2_PALETTE_RGB[15 * 3]);
    expect(mip0.data[3]).toBe(255);

    const mip2 = decodeWal(wal, { mipLevel: 2 });
    expect(mip2.width).toBe(4);
    expect(mip2.height).toBe(4);
    expect(mip2.data.byteLength).toBe(4 * 4 * 4);

    expect(() => decodeWal(new Uint8Array(32))).toThrow(/Invalid WAL/i);
  });

  it('matches retail colormap.pcx palette 768/768 bytes and decodes retail .wal textures cleanly', () => {
    if (!HAS_PBALL) return;

    const pcxPath = path.join(PBALL_DIR, 'pics', 'colormap.pcx');
    if (fs.existsSync(pcxPath)) {
      const pcxPal = extractPcxPalette(new Uint8Array(fs.readFileSync(pcxPath)));
      expect(pcxPal).not.toBeNull();
      expect(pcxPal!.byteLength).toBe(768);
      expect(Buffer.compare(Buffer.from(Q2_PALETTE_RGB), Buffer.from(pcxPal!))).toBe(0);
    }

    const walDir = path.join(PBALL_DIR, 'textures', 'pball');
    const walFiles = fs.readdirSync(walDir).filter((f) => f.toLowerCase().endsWith('.wal'));
    expect(walFiles.length).toBeGreaterThan(0);

    for (const file of walFiles) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(walDir, file)));
      const d0 = decodeWal(bytes, { mipLevel: 0 });
      expect(d0.width).toBeGreaterThan(0);
      expect(d0.height).toBeGreaterThan(0);
      expect(d0.data.byteLength).toBe(d0.width * d0.height * 4);

      const d1 = decodeWal(bytes, { mipLevel: 1 });
      expect(d1.data.byteLength).toBe(d1.width * d1.height * 4);
    }
  });
});

describe('Round 4 SoTA: Quake 3 / DP3 .md3 weapon parser', () => {
  it('rejects truncated or non-IDP3 buffers cleanly', () => {
    expect(() => parseMd3(new Uint8Array(16))).toThrow(/too short/i);
    const bad = new Uint8Array(128);
    bad.set([0x42, 0x41, 0x44, 0x21], 0);
    expect(() => parseMd3(bad)).toThrow(/Invalid MD3 magic/i);
  });

  it('parses all 8 retail DP3 w_*.md3 markers with finite vertices, normals, UVs, and grip pivot', () => {
    if (!HAS_PBALL) return;

    const entries = Object.entries(MARKER_MD3_ASSETS);
    expect(entries.length).toBe(8);

    for (const [, spec] of entries) {
      const fullPath = path.join(PBALL_DIR, spec.md3Path);
      expect(fs.existsSync(fullPath)).toBe(true);

      const parsed = parseMd3(new Uint8Array(fs.readFileSync(fullPath)), {
        convertToThreeRigSpace: true,
        centerToGripPivot: true,
      });

      expect(parsed.version).toBe(MD3_VERSION);
      expect(parsed.numFrames).toBeGreaterThanOrEqual(1);
      expect(parsed.surfaces.length).toBeGreaterThanOrEqual(1);

      let totalTris = 0;
      for (const s of parsed.surfaces) {
        expect(s.numVerts).toBeGreaterThan(10);
        expect(s.numTriangles).toBeGreaterThan(10);
        expect(s.positions.length).toBe(s.numVerts * 3);
        expect(s.normals.length).toBe(s.numVerts * 3);
        expect(s.uvs.length).toBe(s.numVerts * 2);
        expect(s.indices.length).toBe(s.numTriangles * 3);

        for (let i = 0; i < s.positions.length; i++) {
          expect(Number.isFinite(s.positions[i])).toBe(true);
          expect(Number.isFinite(s.normals[i])).toBe(true);
        }
        for (let i = 0; i < s.indices.length; i++) {
          expect(s.indices[i]).toBeGreaterThanOrEqual(0);
          expect(s.indices[i]).toBeLessThan(s.numVerts);
        }
        totalTris += s.numTriangles;
      }
      expect(totalTris).toBeGreaterThan(100);

      // Grip-centered bounds should fit comfortably in meter scale (< 1.5m span)
      const spanX = parsed.boundsMax[0] - parsed.boundsMin[0];
      const spanY = parsed.boundsMax[1] - parsed.boundsMin[1];
      const spanZ = parsed.boundsMax[2] - parsed.boundsMin[2];
      expect(spanX).toBeGreaterThan(0.01);
      expect(spanX).toBeLessThan(1.5);
      expect(spanY).toBeLessThan(1.5);
      expect(spanZ).toBeLessThan(1.5);
    }
  });
});

describe('Round 4 SoTA: /assets/pball/ players/ & models/ allowlist security', () => {
  it('permits safe read-only players/ & models/ paths and blocks traversal or unlisted roots', () => {
    if (!HAS_PBALL) return;
    const repo = new MapRepository(PBALL_DIR);

    expect(repo.resolveSafeAssetPath('players/male/defaultb_jersey.png')).not.toBeNull();
    expect(repo.resolveSafeAssetPath('players/male/defaultb_jersey_n.png')).not.toBeNull();
    expect(repo.resolveSafeAssetPath('players/male/defaultb_mask.png')).not.toBeNull();
    expect(repo.resolveSafeAssetPath('models/weapons/g_autoc/w_autoc.md3')).not.toBeNull();
    expect(repo.resolveSafeAssetPath('models/weapons/g_pgp/w_pgp.md3')).not.toBeNull();

    // Traversal and disallowed directories must be rejected
    expect(repo.resolveSafeAssetPath('../pball/players/male/defaultb_jersey.png')).toBeNull();
    expect(repo.resolveSafeAssetPath('players/../../Windows/win.ini')).toBeNull();
    expect(repo.resolveSafeAssetPath('players\\male\\defaultb_jersey.png')).toBeNull();
    expect(repo.resolveSafeAssetPath('pics/colormap.pcx')).toBeNull();
    expect(repo.resolveSafeAssetPath('configs/default.cfg')).toBeNull();
  });

  it('serves players/ & models/ over HTTP while rejecting traversal with 404', async () => {
    if (!HAS_PBALL) return;

    const srv = createDp3Server({ pballDir: PBALL_DIR, maxPlayersPerRoom: 8 });
    await new Promise<void>((resolve) => srv.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.httpServer.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const rPlayer = await fetch(`http://127.0.0.1:${port}/assets/pball/players/male/defaultb_jersey.png`);
      expect(rPlayer.status).toBe(200);
      expect((await rPlayer.arrayBuffer()).byteLength).toBeGreaterThan(1000);

      const rMd3 = await fetch(`http://127.0.0.1:${port}/assets/pball/models/weapons/g_autoc/w_autoc.md3`);
      expect(rMd3.status).toBe(200);
      expect((await rMd3.arrayBuffer()).byteLength).toBeGreaterThan(1000);

      const rBlocked = await fetch(`http://127.0.0.1:${port}/assets/pball/players/%2e%2e/%2e%2e/package.json`);
      expect(rBlocked.status).toBe(404);
    } finally {
      await srv.close();
    }
  });
});

describe('Round 4 SoTA: TSL worldMaterials node-graph integrity', () => {
  it('computes finite getCacheKey across all TSL node slots without cyclic ReferenceNode recursion', () => {
    for (const texName of ['pball/brick1_1', 'pball/chain_fence', 'pball/snow_ground', 'pball/glass1']) {
      const mat = createWorldMaterial(texName, { roughness: 0.72, metalness: 0.04 });
      expect(typeof mat.colorNode?.getCacheKey()).toBe('number');
      expect(typeof mat.normalNode?.getCacheKey()).toBe('number');
      expect(typeof mat.roughnessNode?.getCacheKey()).toBe('number');
      expect(typeof mat.metalnessNode?.getCacheKey()).toBe('number');
      expect(typeof mat.emissiveNode?.getCacheKey()).toBe('number');
    }
    setWorldShaderQuality('ultra');
    setWorldShaderQuality('raw');
    setWorldShaderQuality('esports');
  });
});

describe('Round 5 Asset Diet: 15x denser g_*/tris.md3 & <1.2MB single-atlas WebP cache', () => {
  it('parses all 7 high-detail g_*/tris.md3 markers (<100 KB, 2,000-6,000 tris) plus PGP fallback', () => {
    if (!HAS_PBALL) return;

    const highDetailIds = ['autococker', 'automag', 'carbine', 'spyder', 'stingray', 'trracer', 'vm68'] as const;
    for (const id of highDetailIds) {
      const spec = MARKER_MD3_ASSETS[id];
      expect(spec.md3Path).toMatch(/\/tris\.md3$/);
      const fullPath = path.join(PBALL_DIR, spec.md3Path);
      expect(fs.existsSync(fullPath)).toBe(true);

      const bytes = new Uint8Array(fs.readFileSync(fullPath));
      expect(bytes.byteLength, `${id} tris.md3 size`).toBeLessThan(100 * 1024);

      const parsed = parseMd3(bytes, {
        convertToThreeRigSpace: true,
        centerToGripPivot: true,
        forwardAxis: spec.forwardAxis,
        targetLengthMeters: spec.targetLengthMeters,
        gripFromRearFrac: spec.gripFromRearFrac,
        gripHeightFrac: spec.gripHeightFrac,
      });

      const totalTris = parsed.surfaces.reduce((acc, s) => acc + s.numTriangles, 0);
      expect(totalTris, `${id} triangle count`).toBeGreaterThanOrEqual(2000);
      expect(totalTris, `${id} triangle count`).toBeLessThanOrEqual(6000);

      // Barrel points along -Z and grip pivot sits inside bounds around (0,0,0)
      const lenZ = parsed.boundsMax[2] - parsed.boundsMin[2];
      expect(lenZ).toBeCloseTo(spec.targetLengthMeters, 1);
      expect(parsed.boundsMin[2]).toBeLessThan(-0.2);
      expect(parsed.boundsMax[2]).toBeGreaterThan(0);
    }

    // PGP keeps w_pgp.md3 cleanly
    const pgpSpec = MARKER_MD3_ASSETS.pgp;
    expect(pgpSpec.md3Path).toBe('models/weapons/g_pgp/w_pgp.md3');
    const pgpFull = path.join(PBALL_DIR, pgpSpec.md3Path);
    expect(fs.existsSync(pgpFull)).toBe(true);
    const pgpParsed = parseMd3(new Uint8Array(fs.readFileSync(pgpFull)), {
      convertToThreeRigSpace: true,
      centerToGripPivot: true,
      forwardAxis: pgpSpec.forwardAxis,
      targetLengthMeters: pgpSpec.targetLengthMeters,
    });
    expect(pgpParsed.surfaces.reduce((a, s) => a + s.numTriangles, 0)).toBeGreaterThan(100);
  });

  it('verifies baked apps/client/public/.cache/char/ manifest, <1.2 MB total diet, and zero git-tracked .cache/ files', () => {
    const cacheDir = path.resolve(process.cwd(), 'apps/client/public/.cache/char');
    const manifestPath = path.join(cacheDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return;

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      version: number;
      atlas: {
        width: number;
        height: number;
        files: { albedo: string; maskRough: string; normal: string };
        parts: Record<string, { u0: number; v0: number; u1: number; v1: number }>;
      };
      weapons: Record<string, { width: number; height: number; albedo: string; normal: string }>;
    };

    expect(manifest.version).toBe(1);
    expect(manifest.atlas.width).toBe(1536);
    expect(manifest.atlas.height).toBe(1024);

    for (const part of ['jersey', 'pants', 'mask', 'lens', 'gloves', 'shoes']) {
      const rect = manifest.atlas.parts[part];
      expect(rect, `atlas part ${part}`).toBeDefined();
      expect(rect.u0).toBeGreaterThanOrEqual(0);
      expect(rect.u1).toBeLessThanOrEqual(1);
      expect(rect.u1).toBeGreaterThan(rect.u0);
      expect(rect.v0).toBeGreaterThanOrEqual(0);
      expect(rect.v1).toBeLessThanOrEqual(1);
      expect(rect.v1).toBeGreaterThan(rect.v0);
    }

    const expectedFiles = [
      manifest.atlas.files.albedo,
      manifest.atlas.files.maskRough,
      manifest.atlas.files.normal,
    ];
    for (const id of Object.keys(MARKER_MD3_ASSETS)) {
      const w = manifest.weapons[id];
      expect(w, `weapon manifest ${id}`).toBeDefined();
      expectedFiles.push(w.albedo, w.normal);
    }

    let totalBytes = 0;
    for (const rel of expectedFiles) {
      const full = path.join(cacheDir, rel);
      expect(fs.existsSync(full), `missing baked asset ${rel}`).toBe(true);
      const sz = fs.statSync(full).size;
      expect(sz).toBeGreaterThan(500);
      totalBytes += sz;
    }

    // Strict Round 5 Asset Diet ceiling: < 1.2 MB total (down from 54.25 MB raw PNGs!)
    expect(totalBytes).toBeLessThan(1.2 * 1024 * 1024);

    // Zero .cache/ files tracked in git
    const tracked = execFileSync('git', ['ls-files', '--', '.cache', 'apps/client/public/.cache'], {
      cwd: process.cwd(),
      encoding: 'utf8',
    }).trim();
    expect(tracked).toBe('');
  });
});
