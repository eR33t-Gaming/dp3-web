import {
  BspBaseZone,
  BspBrush,
  BspBrushSide,
  BspEntity,
  BspFace,
  BspFlagPoint,
  BspMapData,
  BspPickupPoint,
  BspPlane,
  BspSpawnPoint,
  BspSubModel,
  BspTexInfo,
  CONTENTS_LADDER,
  CONTENTS_PLAYERCLIP,
  CONTENTS_SOLID,
  CONTENTS_WATER,
  CONTENTS_WINDOW,
  SURF_NODRAW,
  SURF_SKY,
  SURF_WARP,
  SpawnLoadout,
  TeamColor,
  Vec3,
} from './types.js';

const IBSP_MAGIC = 0x50534249; // 'IBSP' little-endian
const IBSP_VERSION = 38;

const LUMP_ENTITIES = 0;
const LUMP_PLANES = 1;
const LUMP_VERTICES = 2;
const LUMP_NODES = 4;
const LUMP_TEXINFO = 5;
const LUMP_FACES = 6;
const LUMP_LIGHTING = 7;
const LUMP_LEAFS = 8;
const LUMP_LEAFBRUSHES = 10;
const LUMP_EDGES = 11;
const LUMP_SURFEDGES = 12;
const LUMP_MODELS = 13;
const LUMP_BRUSHES = 14;
const LUMP_BRUSHSIDES = 15;

interface LumpDir {
  offset: number;
  length: number;
}

interface RawNode {
  children: [number, number];
}

interface RawLeaf {
  contents: number;
  firstLeafBrush: number;
  numLeafBrushes: number;
}

function readCString(bytes: Uint8Array, offset: number, maxLen: number): string {
  let end = offset;
  const limit = Math.min(bytes.length, offset + maxLen);
  while (end < limit && bytes[end] !== 0) end++;
  let out = '';
  for (let i = offset; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out.trim();
}

function cleanQ2Message(raw: string): string {
  return raw
    .replace(/\\n/g, ' — ')
    .replace(/[\x00-\x1f\x7f-\xff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseVec3(str: string | undefined): Vec3 | undefined {
  if (!str) return undefined;
  const parts = str.trim().split(/\s+/).map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return [parts[0], parts[1], parts[2]];
}

function normalizeTeamColor(raw: string | undefined, fallback: TeamColor): TeamColor {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'red' || v === 'blue' || v === 'purple' || v === 'yellow') return v;
  return fallback;
}

export function parseEntitiesText(text: string): BspEntity[] {
  const entities: BspEntity[] = [];
  const blockRe = /\{([^}]*)\}/g;
  let blockMatch: RegExpExecArray | null;
  while ((blockMatch = blockRe.exec(text)) !== null) {
    const body = blockMatch[1];
    const properties: Record<string, string> = {};
    const kvRe = /"([^"]+)"\s+"([^"]*)"/g;
    let kvMatch: RegExpExecArray | null;
    while ((kvMatch = kvRe.exec(body)) !== null) {
      properties[kvMatch[1]] = kvMatch[2];
    }
    const classname = properties.classname ?? '';
    if (!classname) continue;

    const origin = parseVec3(properties.origin);
    const angleNum = properties.angle !== undefined ? Number(properties.angle) : undefined;
    const teamNum = properties.teamnumber !== undefined ? Number(properties.teamnumber) : undefined;
    let modelIndex: number | undefined;
    if (properties.model && properties.model.startsWith('*')) {
      const idx = Number(properties.model.slice(1));
      if (Number.isInteger(idx) && idx > 0) modelIndex = idx;
    }

    entities.push({
      classname,
      properties,
      origin,
      angle: Number.isFinite(angleNum) ? angleNum : undefined,
      teamnumber: Number.isInteger(teamNum) ? teamNum : undefined,
      modelIndex,
    });
  }
  return entities;
}

function computeBrushBounds(sides: BspBrushSide[]): { mins: Vec3; maxs: Vec3 } {
  const mins: Vec3 = [-Infinity, -Infinity, -Infinity];
  const maxs: Vec3 = [Infinity, Infinity, Infinity];

  for (const s of sides) {
    const [nx, ny, nz] = s.plane.normal;
    const d = s.plane.dist;
    if (nx > 0.999) maxs[0] = Math.min(maxs[0], d);
    else if (nx < -0.999) mins[0] = Math.max(mins[0], -d);
    if (ny > 0.999) maxs[1] = Math.min(maxs[1], d);
    else if (ny < -0.999) mins[1] = Math.max(mins[1], -d);
    if (nz > 0.999) maxs[2] = Math.min(maxs[2], d);
    else if (nz < -0.999) mins[2] = Math.max(mins[2], -d);
  }

  for (let i = 0; i < 3; i++) {
    if (!Number.isFinite(mins[i])) mins[i] = -16384;
    if (!Number.isFinite(maxs[i])) maxs[i] = 16384;
  }
  return { mins, maxs };
}

function collectModelBrushIndices(
  headNode: number,
  nodes: RawNode[],
  leafs: RawLeaf[],
  leafBrushes: Uint16Array,
  out: Set<number>,
): void {
  const stack: number[] = [headNode];
  const visitedNodes = new Set<number>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur < 0) {
      const leafIdx = -(cur + 1);
      const leaf = leafs[leafIdx];
      if (!leaf) continue;
      for (let i = 0; i < leaf.numLeafBrushes; i++) {
        const bIdx = leafBrushes[leaf.firstLeafBrush + i];
        if (bIdx !== undefined) out.add(bIdx);
      }
    } else {
      if (visitedNodes.has(cur)) continue;
      visitedNodes.add(cur);
      const node = nodes[cur];
      if (!node) continue;
      stack.push(node.children[0], node.children[1]);
    }
  }
}

function parseSpawnLoadout(props: Record<string, string>): SpawnLoadout | undefined {
  const get = (k: string): string | undefined => {
    for (const [pk, pv] of Object.entries(props)) {
      if (pk.toLowerCase() === k) return pv;
    }
    return undefined;
  };
  const marker = get('givegun');
  const barrel = get('givebarrel');
  const ammoRaw = get('giveammo');
  const hopperRaw = get('givehopper');
  const co2 = get('loadedco2') ?? get('giveco2');
  if (!marker && !barrel && !ammoRaw && !hopperRaw && !co2) return undefined;
  return {
    marker: marker?.toLowerCase(),
    barrel: barrel?.toLowerCase(),
    ammo: ammoRaw ? Number(ammoRaw) : undefined,
    hopper: hopperRaw ? Number(hopperRaw) : undefined,
    co2: co2?.toLowerCase(),
  };
}

export function parseBsp(
  bytes: Uint8Array,
  mapName: string,
  entOverrideText?: string,
): BspMapData {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 8 + 19 * 8) {
    throw new Error(`BSP "${mapName}" is too small (${bytes.byteLength} bytes)`);
  }
  const magic = view.getUint32(0, true);
  const version = view.getInt32(4, true);
  if (magic !== IBSP_MAGIC || version !== IBSP_VERSION) {
    throw new Error(`BSP "${mapName}" is not Quake 2 IBSP v38 (got magic=0x${magic.toString(16)}, v=${version})`);
  }

  const lumps: LumpDir[] = [];
  for (let i = 0; i < 19; i++) {
    lumps.push({
      offset: view.getInt32(8 + i * 8, true),
      length: view.getInt32(12 + i * 8, true),
    });
  }

  // Entities
  const entLump = lumps[LUMP_ENTITIES];
  const rawEntText = entOverrideText ?? readCString(bytes, entLump.offset, entLump.length);
  const entities = parseEntitiesText(rawEntText);

  // Planes (20 bytes each)
  const planeLump = lumps[LUMP_PLANES];
  const numPlanes = Math.floor(planeLump.length / 20);
  const planes: BspPlane[] = new Array(numPlanes);
  for (let i = 0; i < numPlanes; i++) {
    const off = planeLump.offset + i * 20;
    planes[i] = {
      normal: [
        view.getFloat32(off, true),
        view.getFloat32(off + 4, true),
        view.getFloat32(off + 8, true),
      ],
      dist: view.getFloat32(off + 12, true),
      type: view.getInt32(off + 16, true),
    };
  }

  // Vertices (12 bytes each)
  const vertLump = lumps[LUMP_VERTICES];
  const numVerts = Math.floor(vertLump.length / 12);
  const vertices: Vec3[] = new Array(numVerts);
  for (let i = 0; i < numVerts; i++) {
    const off = vertLump.offset + i * 12;
    vertices[i] = [
      view.getFloat32(off, true),
      view.getFloat32(off + 4, true),
      view.getFloat32(off + 8, true),
    ];
  }

  // Nodes (28 bytes each)
  const nodeLump = lumps[LUMP_NODES];
  const numNodes = Math.floor(nodeLump.length / 28);
  const nodes: RawNode[] = new Array(numNodes);
  for (let i = 0; i < numNodes; i++) {
    const off = nodeLump.offset + i * 28;
    nodes[i] = {
      children: [view.getInt32(off + 4, true), view.getInt32(off + 8, true)],
    };
  }

  // TexInfo (76 bytes each)
  const texLump = lumps[LUMP_TEXINFO];
  const numTex = Math.floor(texLump.length / 76);
  const texInfos: BspTexInfo[] = new Array(numTex);
  for (let i = 0; i < numTex; i++) {
    const off = texLump.offset + i * 76;
    texInfos[i] = {
      uAxis: [view.getFloat32(off, true), view.getFloat32(off + 4, true), view.getFloat32(off + 8, true)],
      uOffset: view.getFloat32(off + 12, true),
      vAxis: [view.getFloat32(off + 16, true), view.getFloat32(off + 20, true), view.getFloat32(off + 24, true)],
      vOffset: view.getFloat32(off + 28, true),
      flags: view.getInt32(off + 32, true),
      value: view.getInt32(off + 36, true),
      texture: readCString(bytes, off + 40, 32).replace(/\\/g, '/'),
      nextTexInfo: view.getInt32(off + 72, true),
    };
  }

  // Edges (4 bytes each)
  const edgeLump = lumps[LUMP_EDGES];
  const numEdges = Math.floor(edgeLump.length / 4);
  const edges = new Uint16Array(numEdges * 2);
  for (let i = 0; i < numEdges; i++) {
    const off = edgeLump.offset + i * 4;
    edges[i * 2] = view.getUint16(off, true);
    edges[i * 2 + 1] = view.getUint16(off + 2, true);
  }

  // SurfEdges (4 bytes each)
  const surfEdgeLump = lumps[LUMP_SURFEDGES];
  const numSurfEdges = Math.floor(surfEdgeLump.length / 4);
  const surfEdges = new Int32Array(numSurfEdges);
  for (let i = 0; i < numSurfEdges; i++) {
    surfEdges[i] = view.getInt32(surfEdgeLump.offset + i * 4, true);
  }

  // Leafs (28 bytes each)
  const leafLump = lumps[LUMP_LEAFS];
  const numLeafs = Math.floor(leafLump.length / 28);
  const leafs: RawLeaf[] = new Array(numLeafs);
  for (let i = 0; i < numLeafs; i++) {
    const off = leafLump.offset + i * 28;
    leafs[i] = {
      contents: view.getInt32(off, true),
      firstLeafBrush: view.getUint16(off + 24, true),
      numLeafBrushes: view.getUint16(off + 26, true),
    };
  }

  // LeafBrushes (2 bytes each)
  const lbLump = lumps[LUMP_LEAFBRUSHES];
  const numLB = Math.floor(lbLump.length / 2);
  const leafBrushes = new Uint16Array(numLB);
  for (let i = 0; i < numLB; i++) {
    leafBrushes[i] = view.getUint16(lbLump.offset + i * 2, true);
  }

  // Models (48 bytes each)
  const modelLump = lumps[LUMP_MODELS];
  const numModels = Math.floor(modelLump.length / 48);
  const submodels: BspSubModel[] = new Array(numModels);
  for (let i = 0; i < numModels; i++) {
    const off = modelLump.offset + i * 48;
    submodels[i] = {
      index: i,
      mins: [view.getFloat32(off, true), view.getFloat32(off + 4, true), view.getFloat32(off + 8, true)],
      maxs: [view.getFloat32(off + 12, true), view.getFloat32(off + 16, true), view.getFloat32(off + 20, true)],
      origin: [view.getFloat32(off + 24, true), view.getFloat32(off + 28, true), view.getFloat32(off + 32, true)],
      headNode: view.getInt32(off + 36, true),
      firstFace: view.getInt32(off + 40, true),
      numFaces: view.getInt32(off + 44, true),
    };
  }

  // Determine which submodels are solid world geometry vs non-solid/dynamic entities
  // (base triggers, trigger_*, func_door, func_plat):
  // - Omit `func_door` since static BSP doors do not animate open (avoids sealing spawns on castle1/propaint1).
  // - Omit `func_plat` so dynamic elevator physics (`MapDynamicsController`) & moving plat meshes never
  //   double-collide or z-fight with a frozen top-position ghost brush. Both `map.submodels` & `map.entities`
  //   retain all `func_plat` metadata intact.
  const solidModelIndices = new Set<number>([0]);
  for (const ent of entities) {
    if (ent.modelIndex === undefined) continue;
    const cn = ent.classname.toLowerCase();
    if (
      cn === 'func_wall' ||
      cn === 'func_explosive' ||
      cn === 'func_object' ||
      cn === 'func_rotating'
    ) {
      solidModelIndices.add(ent.modelIndex);
    }
  }

  // Collect exact brushes belonging to solid models (excludes `base` capture triggers!)
  const activeBrushIndices = new Set<number>();
  for (const mIdx of solidModelIndices) {
    const sm = submodels[mIdx];
    if (sm) {
      collectModelBrushIndices(sm.headNode, nodes, leafs, leafBrushes, activeBrushIndices);
    }
  }

  // BrushSides (4 bytes each)
  const bsLump = lumps[LUMP_BRUSHSIDES];
  const numBS = Math.floor(bsLump.length / 4);
  const rawBrushSides: { planeNum: number; texInfo: number }[] = new Array(numBS);
  for (let i = 0; i < numBS; i++) {
    const off = bsLump.offset + i * 4;
    rawBrushSides[i] = {
      planeNum: view.getUint16(off, true),
      texInfo: view.getInt16(off + 2, true),
    };
  }

  // Brushes (12 bytes each)
  const brushLump = lumps[LUMP_BRUSHES];
  const numBrushes = Math.floor(brushLump.length / 12);
  const brushes: BspBrush[] = [];
  const RELEVANT_CONTENTS =
    CONTENTS_SOLID | CONTENTS_WINDOW | CONTENTS_PLAYERCLIP | CONTENTS_WATER | CONTENTS_LADDER;

  for (let i = 0; i < numBrushes; i++) {
    if (!activeBrushIndices.has(i)) continue;
    const off = brushLump.offset + i * 12;
    const firstSide = view.getInt32(off, true);
    const numSides = view.getInt32(off + 4, true);
    const contents = view.getInt32(off + 8, true);
    if ((contents & RELEVANT_CONTENTS) === 0 || numSides < 4) continue;

    const sides: BspBrushSide[] = [];
    for (let s = 0; s < numSides; s++) {
      const rs = rawBrushSides[firstSide + s];
      if (!rs) continue;
      const plane = planes[rs.planeNum];
      if (!plane) continue;
      const surfaceFlags = rs.texInfo >= 0 && texInfos[rs.texInfo] ? texInfos[rs.texInfo].flags : 0;
      sides.push({ plane, surfaceFlags });
    }
    if (sides.length < 4) continue;
    const { mins, maxs } = computeBrushBounds(sides);
    brushes.push({ index: i, contents, sides, mins, maxs });
  }

  // Faces (20 bytes each) + Lump 7 (LUMP_LIGHTING) — include worldspawn + visible func_* submodels (skip `base` triggers!)
  const faceLump = lumps[LUMP_FACES];
  const lightLump = lumps[LUMP_LIGHTING];
  const hasLightingLump =
    lightLump !== undefined &&
    lightLump.offset >= 0 &&
    lightLump.length > 0 &&
    lightLump.offset + lightLump.length <= bytes.byteLength;
  const lightingLump = hasLightingLump
    ? bytes.slice(lightLump.offset, lightLump.offset + lightLump.length)
    : undefined;

  const visibleFaceRanges: [number, number][] = [];
  for (const mIdx of solidModelIndices) {
    const sm = submodels[mIdx];
    if (sm && sm.numFaces > 0) {
      visibleFaceRanges.push([sm.firstFace, sm.firstFace + sm.numFaces]);
    }
  }
  const faces: BspFace[] = [];
  let litFaceCount = 0;
  for (const [startFace, endFace] of visibleFaceRanges) {
    for (let fi = startFace; fi < endFace; fi++) {
      const off = faceLump.offset + fi * 20;
      if (off + 20 > faceLump.offset + faceLump.length) continue;
      const planeNum = view.getUint16(off, true);
      const side = view.getInt16(off + 2, true);
      const firstEdge = view.getInt32(off + 4, true);
      const numEdges = view.getInt16(off + 8, true);
      const texInfoIdx = view.getInt16(off + 10, true);
      const styles: [number, number, number, number] = [
        bytes[off + 12],
        bytes[off + 13],
        bytes[off + 14],
        bytes[off + 15],
      ];
      const lightOffset = view.getInt32(off + 16, true);
      if (numEdges < 3) continue;

      const ti = texInfos[texInfoIdx];
      if (!ti) continue;
      if ((ti.flags & (SURF_SKY | SURF_NODRAW)) !== 0) continue;
      if (/^e1u1\/trigger|common\/|clip|skip|hint|origin/i.test(ti.texture)) continue;

      const plane = planes[planeNum];
      if (!plane) continue;
      const normal: Vec3 =
        side !== 0
          ? [-plane.normal[0], -plane.normal[1], -plane.normal[2]]
          : [plane.normal[0], plane.normal[1], plane.normal[2]];

      const polyVerts: Vec3[] = [];
      const polyUvs: [number, number][] = [];
      let minU = Infinity;
      let maxU = -Infinity;
      let minV = Infinity;
      let maxV = -Infinity;
      for (let e = 0; e < numEdges; e++) {
        const se = surfEdges[firstEdge + e];
        const vIdx = se >= 0 ? edges[se * 2] : edges[-se * 2 + 1];
        const v = vertices[vIdx];
        if (!v) continue;
        polyVerts.push(v);
        const u = v[0] * ti.uAxis[0] + v[1] * ti.uAxis[1] + v[2] * ti.uAxis[2] + ti.uOffset;
        const vCoord = v[0] * ti.vAxis[0] + v[1] * ti.vAxis[1] + v[2] * ti.vAxis[2] + ti.vOffset;
        polyUvs.push([u, vCoord]);
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (vCoord < minV) minV = vCoord;
        if (vCoord > maxV) maxV = vCoord;
      }
      if (polyVerts.length < 3) continue;

      let lightmapMin: [number, number] | undefined;
      let lightmapExtents: [number, number] | undefined;
      let lightmapRgb: Uint8Array | undefined;

      if (
        lightingLump !== undefined &&
        lightOffset >= 0 &&
        styles[0] !== 255 &&
        (ti.flags & SURF_WARP) === 0
      ) {
        const lmMinU = Math.floor(minU / 16);
        const lmMaxU = Math.ceil(maxU / 16);
        const lmMinV = Math.floor(minV / 16);
        const lmMaxV = Math.ceil(maxV / 16);
        const lmW = lmMaxU - lmMinU + 1;
        const lmH = lmMaxV - lmMinV + 1;
        const byteLen = lmW * lmH * 3;
        if (
          lmW >= 1 &&
          lmH >= 1 &&
          lmW <= 256 &&
          lmH <= 256 &&
          lightOffset + byteLen <= lightingLump.byteLength
        ) {
          let activeStyles = 0;
          for (let si = 0; si < 4; si++) {
            if (styles[si] === 255) break;
            if (lightOffset + (si + 1) * byteLen <= lightingLump.byteLength) {
              activeStyles++;
            } else {
              break;
            }
          }
          if (activeStyles <= 1) {
            lightmapRgb = lightingLump.subarray(lightOffset, lightOffset + byteLen);
          } else {
            const combined = new Uint8Array(byteLen);
            for (let p = 0; p < byteLen; p++) {
              let sum = 0;
              for (let si = 0; si < activeStyles; si++) {
                sum += lightingLump[lightOffset + si * byteLen + p];
              }
              combined[p] = sum > 255 ? 255 : sum;
            }
            lightmapRgb = combined;
          }
          lightmapMin = [lmMinU, lmMinV];
          lightmapExtents = [lmW, lmH];
          litFaceCount++;
        }
      }

      faces.push({
        planeNum,
        side,
        texInfo: texInfoIdx,
        vertices: polyVerts,
        uvs: polyUvs,
        normal,
        surfaceFlags: ti.flags,
        texture: ti.texture,
        lightOffset,
        styles,
        lightmapMin,
        lightmapExtents,
        lightmapRgb,
      });
    }
  }

  // Worldspawn metadata
  const worldEnt = entities.find((e) => e.classname === 'worldspawn');
  const wp = worldEnt?.properties ?? {};
  const title = wp.message ? cleanQ2Message(wp.message) : mapName;
  const sky = wp.sky ?? 'pbsky3';
  const team1Color = normalizeTeamColor(wp.team1, 'red');
  const team2Color = normalizeTeamColor(wp.team2, 'blue');

  // Sun metadata from worldspawn if present
  let sunDir: Vec3 | undefined;
  if (wp._sun_angle) {
    const [yawDeg, pitchDeg] = wp._sun_angle.trim().split(/\s+/).map(Number);
    if (Number.isFinite(yawDeg) && Number.isFinite(pitchDeg)) {
      const y = (yawDeg * Math.PI) / 180;
      const p = (Math.abs(pitchDeg) * Math.PI) / 180;
      sunDir = [-Math.cos(p) * Math.cos(y), -Math.cos(p) * Math.sin(y), Math.sin(p)];
    }
  }
  const sunColor = parseVec3(wp._sun_color) as [number, number, number] | undefined;
  const ambientLight = wp._sun_ambient ? Number(wp._sun_ambient) : undefined;

  // Spawns — Quake 2 / DP2 `info_player_*` entities sit at `floorZ + 24` (player mins.z = -24).
  // Use authentic Q2 small floor-lift (+2u default, probing clear Z offsets if needed) instead of a
  // blind +8u lift that jams standing heads (+32u) into tight 64u ceilings (e.g. `midnight` rooms/roofs).
  const SPAWN_SOLID_MASK = CONTENTS_SOLID | CONTENTS_WINDOW | CONTENTS_PLAYERCLIP;
  const SPAWN_CLEAR_EPS = 0.0625;
  const isStandingHullSolid = (ox: number, oy: number, oz: number): boolean => {
    const minX = ox - 16 - SPAWN_CLEAR_EPS;
    const maxX = ox + 16 + SPAWN_CLEAR_EPS;
    const minY = oy - 16 - SPAWN_CLEAR_EPS;
    const maxY = oy + 16 + SPAWN_CLEAR_EPS;
    const minZ = oz - 24 - SPAWN_CLEAR_EPS;
    const maxZ = oz + 32 + SPAWN_CLEAR_EPS;
    for (let bi = 0; bi < brushes.length; bi++) {
      const b = brushes[bi];
      if ((b.contents & SPAWN_SOLID_MASK) === 0) continue;
      if (
        maxX <= b.mins[0] ||
        minX >= b.maxs[0] ||
        maxY <= b.mins[1] ||
        minY >= b.maxs[1] ||
        maxZ <= b.mins[2] ||
        minZ >= b.maxs[2]
      ) {
        continue;
      }
      let inside = true;
      const sides = b.sides;
      for (let si = 0; si < sides.length; si++) {
        const p = sides[si].plane;
        const nx = p.normal[0];
        const ny = p.normal[1];
        const nz = p.normal[2];
        const cx = ox + (nx < 0 ? 16 : -16);
        const cy = oy + (ny < 0 ? 16 : -16);
        const cz = oz + (nz < 0 ? 32 : -24);
        if (cx * nx + cy * ny + cz * nz - p.dist > SPAWN_CLEAR_EPS) {
          inside = false;
          break;
        }
      }
      if (inside) return true;
    }
    return false;
  };

  const SPAWN_Z_CANDIDATES = [2, 1, 4, 6, 0, 8, -1, 12];
  const spawns: BspSpawnPoint[] = [];
  const rawSpawns = entities.filter(
    (e) =>
      e.origin &&
      (e.classname === 'info_player_deathmatch' ||
        e.classname === 'info_player_start' ||
        e.classname === 'info_player_team1' ||
        e.classname === 'info_player_team2'),
  );
  for (const ent of rawSpawns) {
    let team: 1 | 2 = 1;
    if (ent.classname === 'info_player_team2' || ent.teamnumber === 2) team = 2;
    else if (ent.classname === 'info_player_team1' || ent.teamnumber === 1) team = 1;
    else if (ent.teamnumber && ent.teamnumber > 2) continue;
    else if (spawns.length % 2 === 1) team = 2;

    const ox = ent.origin![0];
    const oy = ent.origin![1];
    const baseZ = ent.origin![2];
    let spawnZ = baseZ + 2;
    for (let ci = 0; ci < SPAWN_Z_CANDIDATES.length; ci++) {
      const candZ = baseZ + SPAWN_Z_CANDIDATES[ci];
      if (!isStandingHullSolid(ox, oy, candZ)) {
        spawnZ = candZ;
        break;
      }
    }

    const yaw = ((ent.angle ?? 0) * Math.PI) / 180;
    spawns.push({
      origin: [ox, oy, spawnZ],
      yaw,
      team,
      loadout: parseSpawnLoadout(ent.properties),
    });
  }

  // Flags (authentic DP2 `flag`, `item_score` as on castle1, or `item_flag_team*`)
  const flags: BspFlagPoint[] = [];
  const flagEnts = entities.filter(
    (e) =>
      e.origin &&
      (e.classname === 'flag' ||
        e.classname === 'item_score' ||
        e.classname === 'item_flag_team1' ||
        e.classname === 'item_flag_team2'),
  );
  let flagSeq = 0;
  for (const ent of flagEnts) {
    let team: 0 | 1 | 2 = 0;
    if (ent.classname === 'item_flag_team1' || ent.teamnumber === 1) team = 1;
    else if (ent.classname === 'item_flag_team2' || ent.teamnumber === 2) team = 2;
    else if (ent.teamnumber && ent.teamnumber > 2) continue;
    flags.push({
      id: `flag_${flagSeq++}`,
      origin: ent.origin!,
      team,
    });
  }

  // Bases (capture zones from `base` brush submodels)
  const bases: BspBaseZone[] = [];
  for (const ent of entities) {
    if (ent.classname !== 'base') continue;
    const team: 1 | 2 = ent.teamnumber === 2 ? 2 : 1;
    if (ent.modelIndex !== undefined && submodels[ent.modelIndex]) {
      const sm = submodels[ent.modelIndex];
      bases.push({
        team,
        mins: [...sm.mins] as Vec3,
        maxs: [...sm.maxs] as Vec3,
        center: [
          (sm.mins[0] + sm.maxs[0]) * 0.5,
          (sm.mins[1] + sm.maxs[1]) * 0.5,
          (sm.mins[2] + sm.maxs[2]) * 0.5,
        ],
      });
    } else if (ent.origin) {
      const o = ent.origin;
      bases.push({
        team,
        mins: [o[0] - 96, o[1] - 96, o[2] - 48],
        maxs: [o[0] + 96, o[1] + 96, o[2] + 96],
        center: [...o] as Vec3,
      });
    }
  }

  // Synthesize base zones from team flags/spawns if map lacks explicit `base` brush models
  for (const team of [1, 2] as const) {
    if (!bases.some((b) => b.team === team)) {
      const anchor =
        flags.find((f) => f.team === team)?.origin ??
        spawns.find((s) => s.team === team)?.origin ??
        [0, 0, 32];
      bases.push({
        team,
        mins: [anchor[0] - 110, anchor[1] - 110, anchor[2] - 64],
        maxs: [anchor[0] + 110, anchor[1] + 110, anchor[2] + 96],
        center: [...anchor] as Vec3,
      });
    }
  }

  // Pickups
  const pickups: BspPickupPoint[] = [];
  let pSeq = 0;
  for (const ent of entities) {
    if (!ent.origin) continue;
    const cn = ent.classname.toLowerCase();
    const t = (ent.properties.type ?? '').toLowerCase();
    if (cn === 'weapon_pballgun') {
      pickups.push({ id: `p_${pSeq++}`, kind: 'marker', subtype: t || 'autococker', origin: ent.origin });
    } else if (cn === 'item_pballammo') {
      pickups.push({ id: `p_${pSeq++}`, kind: 'ammo', subtype: t || '100', origin: ent.origin });
    } else if (cn === 'item_pballco2') {
      pickups.push({ id: `p_${pSeq++}`, kind: 'co2', subtype: t || '12oz', origin: ent.origin });
    } else if (cn === 'item_pballbarrel') {
      pickups.push({ id: `p_${pSeq++}`, kind: 'barrel', subtype: t || 'chrome', origin: ent.origin });
    } else if (cn === 'item_pballhopper') {
      pickups.push({ id: `p_${pSeq++}`, kind: 'hopper', subtype: t || '200', origin: ent.origin });
    } else if (cn === 'item_pballgrenade') {
      pickups.push({ id: `p_${pSeq++}`, kind: 'grenade', subtype: t || 'paint', origin: ent.origin });
    }
  }

  const worldBounds = submodels[0]
    ? { mins: submodels[0].mins, maxs: submodels[0].maxs }
    : { mins: [-1024, -1024, -256] as Vec3, maxs: [1024, 1024, 512] as Vec3 };

  const hasNeutralFlag = flags.some((f) => f.team === 0);
  const gamemodeHint =
    wp.gamemode === '2' || (flags.length === 1 && hasNeutralFlag) ? 'center_ctf' : 'ctf';

  return {
    name: mapName,
    title,
    source: 'bsp',
    sky,
    gamemodeHint,
    teamColors: { 1: team1Color, 2: team2Color },
    bounds: worldBounds,
    faces,
    brushes,
    submodels,
    entities,
    spawns,
    flags,
    bases,
    pickups,
    sunDir,
    sunColor,
    ambientLight,
    lightingLump,
    litFaceCount,
  };
}
