import {
  BreakableMaterial,
  BspBaseZone,
  BspBreakableEntity,
  BspBrush,
  BspBrushSide,
  BspDoorEntity,
  BspEntity,
  BspFace,
  BspFlagPoint,
  BspFuncModelEntity,
  BspIntermissionPoint,
  BspMapData,
  BspPickupPoint,
  BspPlane,
  BspSpawnPoint,
  BspSubModel,
  BspTargetSpeaker,
  BspTexInfo,
  CONTENTS_LADDER,
  CONTENTS_PLAYERCLIP,
  CONTENTS_SOLID,
  CONTENTS_WATER,
  CONTENTS_WINDOW,
  SURF_NODRAW,
  SURF_SKY,
  SURF_TRANS33,
  SURF_TRANS66,
  SURF_WARP,
  SpawnLoadout,
  TeamColor,
  TeamColorsMap,
  TeamId,
  Vec3,
  isTeamId,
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

const DEG2RAD = Math.PI / 180;

function getProp(props: Record<string, string>, key: string): string | undefined {
  if (key in props) return props[key];
  const lower = key.toLowerCase();
  for (const [pk, pv] of Object.entries(props)) {
    if (pk.toLowerCase() === lower) return pv;
  }
  return undefined;
}

function parseFiniteNum(str: string | undefined): number | undefined {
  if (str === undefined) return undefined;
  const trimmed = str.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
}

function parseVec3(str: string | undefined): Vec3 | undefined {
  if (!str) return undefined;
  const parts = str.trim().split(/\s+/).map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return [parts[0], parts[1], parts[2]];
}

function parseValidTeamColor(raw: string | undefined): TeamColor | undefined {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'red' || v === 'blue' || v === 'purple' || v === 'yellow') return v;
  return undefined;
}

function normalizeTeamColor(raw: string | undefined, fallback: TeamColor): TeamColor {
  return parseValidTeamColor(raw) ?? fallback;
}

function pickUnusedTeamColor(
  preferred: readonly TeamColor[],
  used: ReadonlySet<TeamColor>,
): TeamColor {
  for (const c of preferred) {
    if (!used.has(c)) return c;
  }
  return preferred[0];
}

function resolveDoorMoveDir(ent: BspEntity): Vec3 {
  const anglesRaw = getProp(ent.properties, 'angles');
  const angles = parseVec3(anglesRaw);
  if (angles) {
    const [pitch, yaw, roll] = angles;
    if (pitch === 0 && yaw === -1 && roll === 0) return [0, 0, 1];
    if (pitch === 0 && yaw === -2 && roll === 0) return [0, 0, -1];
    const pitchRad = pitch * DEG2RAD;
    const yawRad = yaw * DEG2RAD;
    const cp = Math.cos(pitchRad);
    const sp = Math.sin(pitchRad);
    const cy = Math.cos(yawRad);
    const sy = Math.sin(yawRad);
    const rawX = cp * cy;
    const rawY = cp * sy;
    const rawZ = -sp;
    const len = Math.hypot(rawX, rawY, rawZ);
    if (len > 1e-6) {
      const dx = rawX / len;
      const dy = rawY / len;
      const dz = rawZ / len;
      return [
        Math.abs(dx) < 1e-6 ? 0 : dx,
        Math.abs(dy) < 1e-6 ? 0 : dy,
        Math.abs(dz) < 1e-6 ? 0 : dz,
      ];
    }
  }

  const angle = ent.angle ?? parseFiniteNum(getProp(ent.properties, 'angle'));
  if (angle === -1) return [0, 0, 1];
  if (angle === -2) return [0, 0, -1];
  if (angle !== undefined && Number.isFinite(angle)) {
    const rad = angle * DEG2RAD;
    const dx = Math.cos(rad);
    const dy = Math.sin(rad);
    return [Math.abs(dx) < 1e-6 ? 0 : dx, Math.abs(dy) < 1e-6 ? 0 : dy, 0];
  }

  return [1, 0, 0];
}

function matchBreakableMaterialKeyword(text: string): BreakableMaterial | undefined {
  const v = text.toLowerCase();
  if (/(glass|window)/.test(v)) return 'glass';
  if (/(crate|box)/.test(v)) return 'crate';
  if (/(wood|plank|barrel)/.test(v)) return 'wood';
  if (/(metal|steel|iron|vent)/.test(v)) return 'metal';
  if (/(stone|brick|rock|concrete)/.test(v)) return 'stone';
  return undefined;
}

function inferBreakableMaterial(
  texture: string,
  props: Record<string, string>,
  hasTransparentFace: boolean,
): BreakableMaterial {
  const matProp = getProp(props, 'material')?.trim().toLowerCase();
  if (matProp) {
    if (
      matProp === 'glass' ||
      matProp === 'crate' ||
      matProp === 'wood' ||
      matProp === 'metal' ||
      matProp === 'stone' ||
      matProp === 'default'
    ) {
      return matProp;
    }
    const kw = matchBreakableMaterialKeyword(matProp);
    if (kw) return kw;
    // Classic Half-Life / Q2 numeric func_breakable material codes
    if (matProp === '0' || matProp === '7') return 'glass';
    if (matProp === '1') return 'wood';
    if (matProp === '2' || matProp === '6') return 'metal';
    if (matProp === '4' || matProp === '8') return 'stone';
  }

  const fromTex = matchBreakableMaterialKeyword(texture);
  if (fromTex) return fromTex;

  const extra = `${getProp(props, 'type') ?? ''} ${getProp(props, 'targetname') ?? ''}`.trim();
  if (extra) {
    const fromExtra = matchBreakableMaterialKeyword(extra);
    if (fromExtra) return fromExtra;
  }

  if (hasTransparentFace) return 'glass';
  return 'default';
}

function resolveSubmodelPrimarySurface(
  sm: BspSubModel,
  view: DataView,
  faceLump: LumpDir,
  texInfos: BspTexInfo[],
): { texture: string; hasTransparentFace: boolean } {
  const counts = new Map<string, number>();
  let hasTransparentFace = false;
  const endFace = sm.firstFace + sm.numFaces;
  for (let fi = sm.firstFace; fi < endFace; fi++) {
    const off = faceLump.offset + fi * 20;
    if (off < faceLump.offset || off + 20 > faceLump.offset + faceLump.length) continue;
    const texInfoIdx = view.getInt16(off + 10, true);
    const ti = texInfos[texInfoIdx];
    if (!ti) continue;
    if ((ti.flags & (SURF_SKY | SURF_NODRAW)) !== 0) continue;
    if (/^e1u1\/trigger|common\/|clip|skip|hint|origin/i.test(ti.texture)) continue;
    if ((ti.flags & (SURF_TRANS33 | SURF_TRANS66)) !== 0) {
      hasTransparentFace = true;
    }
    if (ti.texture) {
      counts.set(ti.texture, (counts.get(ti.texture) ?? 0) + 1);
    }
  }
  let bestTex = 'default';
  let bestCount = -1;
  for (const [tex, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      bestTex = tex;
    }
  }
  return { texture: bestTex, hasTransparentFace };
}

function resolveSubmodelWorldAabb(sm: BspSubModel, ent: BspEntity): { mins: Vec3; maxs: Vec3; origin: Vec3 } {
  const ox = (sm.origin[0] ?? 0) + (ent.origin?.[0] ?? 0);
  const oy = (sm.origin[1] ?? 0) + (ent.origin?.[1] ?? 0);
  const oz = (sm.origin[2] ?? 0) + (ent.origin?.[2] ?? 0);
  const mins: Vec3 = [
    Math.min(sm.mins[0], sm.maxs[0]) + ox,
    Math.min(sm.mins[1], sm.maxs[1]) + oy,
    Math.min(sm.mins[2], sm.maxs[2]) + oz,
  ];
  const maxs: Vec3 = [
    Math.max(sm.mins[0], sm.maxs[0]) + ox,
    Math.max(sm.mins[1], sm.maxs[1]) + oy,
    Math.max(sm.mins[2], sm.maxs[2]) + oz,
  ];
  const origin: Vec3 = [
    (mins[0] + maxs[0]) * 0.5,
    (mins[1] + maxs[1]) * 0.5,
    (mins[2] + maxs[2]) * 0.5,
  ];
  return { mins, maxs, origin };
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
    const classname = getProp(properties, 'classname') ?? '';
    if (!classname) continue;

    const origin = parseVec3(getProp(properties, 'origin'));
    const angleNum = parseFiniteNum(getProp(properties, 'angle'));
    const teamNum = parseFiniteNum(getProp(properties, 'teamnumber'));
    let modelIndex: number | undefined;
    const modelProp = getProp(properties, 'model');
    if (modelProp && modelProp.startsWith('*')) {
      const idx = Number(modelProp.slice(1));
      if (Number.isInteger(idx) && idx > 0) modelIndex = idx;
    }

    entities.push({
      classname,
      properties,
      origin,
      angle: angleNum,
      teamnumber: teamNum !== undefined && Number.isInteger(teamNum) ? teamNum : undefined,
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
  // (base triggers, trigger_*, func_door, func_plat, func_breakable, func_explosive):
  // - Omit `func_door`, `func_plat`, `func_breakable`, `func_explosive` so dynamic sim physics
  //   (`MapDynamicsController`) & animated/breakable meshes never double-collide, trap spawns,
  //   or z-fight with frozen static brushes. All metadata stays intact in `map.submodels`,
  //   `map.entities`, `map.doors`, and `map.breakables`.
  const solidModelIndices = new Set<number>([0]);
  for (const ent of entities) {
    if (ent.modelIndex === undefined) continue;
    const cn = ent.classname.toLowerCase();
    if (
      cn === 'func_wall' ||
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
  const worldEnt = entities.find((e) => e.classname.toLowerCase() === 'worldspawn');
  const wp = worldEnt?.properties ?? {};
  const rawMessage = getProp(wp, 'message');
  const title = rawMessage ? cleanQ2Message(rawMessage) : mapName;
  const sky = getProp(wp, 'sky') ?? 'pbsky3';
  const maxTeamsProp = parseFiniteNum(getProp(wp, 'maxteams'));
  const team1Color = normalizeTeamColor(getProp(wp, 'team1'), 'red');
  const explicitTeam2 = parseValidTeamColor(getProp(wp, 'team2'));
  const team2Color =
    explicitTeam2 ??
    pickUnusedTeamColor(['blue', 'red', 'yellow', 'purple'], new Set<TeamColor>([team1Color]));

  // Sun metadata from worldspawn if present
  let sunDir: Vec3 | undefined;
  const sunAngleProp = getProp(wp, '_sun_angle');
  if (sunAngleProp) {
    const [yawDeg, pitchDeg] = sunAngleProp.trim().split(/\s+/).map(Number);
    if (Number.isFinite(yawDeg) && Number.isFinite(pitchDeg)) {
      const y = (yawDeg * Math.PI) / 180;
      const p = (Math.abs(pitchDeg) * Math.PI) / 180;
      sunDir = [-Math.cos(p) * Math.cos(y), -Math.cos(p) * Math.sin(y), Math.sin(p)];
    }
  }
  const sunColor = parseVec3(getProp(wp, '_sun_color')) as [number, number, number] | undefined;
  const ambientLight = parseFiniteNum(getProp(wp, '_sun_ambient'));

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
  const rawSpawns = entities.filter((e) => {
    if (!e.origin) return false;
    const cn = e.classname.toLowerCase();
    return (
      cn === 'info_player_deathmatch' ||
      cn === 'info_player_start' ||
      cn === 'info_player_team1' ||
      cn === 'info_player_team2' ||
      cn === 'info_player_team3' ||
      cn === 'info_player_team4'
    );
  });
  for (const ent of rawSpawns) {
    const cn = ent.classname.toLowerCase();
    let team: TeamId = 1;
    if (cn === 'info_player_team1') team = 1;
    else if (cn === 'info_player_team2') team = 2;
    else if (cn === 'info_player_team3') team = 3;
    else if (cn === 'info_player_team4') team = 4;
    else if (isTeamId(ent.teamnumber)) {
      // Skip DP2 jail respawn markers tagged with teamnumber > 2 on explicit 2-team maps (e.g. `chamber`)
      if (ent.teamnumber > 2 && maxTeamsProp === 2 && getProp(ent.properties, 'jail') === '1') {
        continue;
      }
      team = ent.teamnumber;
    } else if (ent.teamnumber !== undefined && ent.teamnumber > 4) {
      continue;
    } else if (spawns.length % 2 === 1) {
      team = 2;
    }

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

  // Flags (authentic DP2 `flag`, `item_score` as on castle1, or `item_flag_team1..4`)
  const flags: BspFlagPoint[] = [];
  const flagEnts = entities.filter((e) => {
    if (!e.origin) return false;
    const cn = e.classname.toLowerCase();
    return (
      cn === 'flag' ||
      cn === 'item_score' ||
      cn === 'item_flag_team1' ||
      cn === 'item_flag_team2' ||
      cn === 'item_flag_team3' ||
      cn === 'item_flag_team4'
    );
  });
  let flagSeq = 0;
  for (const ent of flagEnts) {
    const cn = ent.classname.toLowerCase();
    let team: 0 | TeamId = 0;
    if (cn === 'item_flag_team1') team = 1;
    else if (cn === 'item_flag_team2') team = 2;
    else if (cn === 'item_flag_team3') team = 3;
    else if (cn === 'item_flag_team4') team = 4;
    else if (isTeamId(ent.teamnumber)) team = ent.teamnumber;
    else if (ent.teamnumber !== undefined && ent.teamnumber > 4) continue;
    flags.push({
      id: `flag_${flagSeq++}`,
      origin: ent.origin!,
      team,
    });
  }

  // Bases (capture zones from `base` brush submodels for teams 1..4)
  const bases: BspBaseZone[] = [];
  for (const ent of entities) {
    if (ent.classname.toLowerCase() !== 'base') continue;
    if (ent.teamnumber !== undefined && ent.teamnumber > 4) continue;
    const team: TeamId = isTeamId(ent.teamnumber) ? ent.teamnumber : 1;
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

  // Auto-detect 2-team vs 4-team map from active spawns, flags, and base zones
  const hasTeam34 =
    spawns.some((s) => s.team === 3 || s.team === 4) ||
    flags.some((f) => f.team === 3 || f.team === 4) ||
    bases.some((b) => b.team === 3 || b.team === 4);
  const activeTeamCount: 2 | 4 = hasTeam34 ? 4 : 2;
  const activeTeams: readonly TeamId[] = activeTeamCount === 4 ? [1, 2, 3, 4] : [1, 2];

  // Build teamColors ({ 1, 2 } on 2-team maps for full backward compatibility, { 1..4 } on 4-team maps)
  let teamColors: TeamColorsMap;
  if (activeTeamCount === 4) {
    const used = new Set<TeamColor>([team1Color, team2Color]);
    const raw3 = parseValidTeamColor(getProp(wp, 'team3'));
    const team3Color =
      raw3 && !used.has(raw3)
        ? raw3
        : pickUnusedTeamColor(['yellow', 'purple', 'red', 'blue'], used);
    used.add(team3Color);
    const raw4 = parseValidTeamColor(getProp(wp, 'team4'));
    const team4Color =
      raw4 && !used.has(raw4)
        ? raw4
        : pickUnusedTeamColor(['purple', 'yellow', 'red', 'blue'], used);
    teamColors = { 1: team1Color, 2: team2Color, 3: team3Color, 4: team4Color };
  } else {
    teamColors = { 1: team1Color, 2: team2Color };
  }

  // Synthesize base zones from team flags/spawns ONLY for active teams when explicit `base` brushes are absent
  for (const team of activeTeams) {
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
    const t = (getProp(ent.properties, 'type') ?? '').toLowerCase();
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

  // Dynamic sliding `func_door`, shattering `func_breakable`/`func_explosive`, decorative `func_model`,
  // `info_player_intermission` camera point, and spatial `target_speaker` emitters
  const doors: BspDoorEntity[] = [];
  const breakables: BspBreakableEntity[] = [];
  const funcModels: BspFuncModelEntity[] = [];
  const speakers: BspTargetSpeaker[] = [];
  let intermission: BspIntermissionPoint | undefined;

  let doorSeq = 0;
  let breakableSeq = 0;
  let funcModelSeq = 0;

  for (const ent of entities) {
    const cn = ent.classname.toLowerCase();

    if (cn === 'func_door') {
      if (ent.modelIndex === undefined || !submodels[ent.modelIndex]) continue;
      const sm = submodels[ent.modelIndex];
      const { mins, maxs, origin } = resolveSubmodelWorldAabb(sm, ent);
      const moveDir = resolveDoorMoveDir(ent);
      const rawLip = parseFiniteNum(getProp(ent.properties, 'lip'));
      const lip = rawLip !== undefined ? rawLip : 8;
      const sizeX = maxs[0] - mins[0];
      const sizeY = maxs[1] - mins[1];
      const sizeZ = maxs[2] - mins[2];
      const travelDist = Math.max(
        8,
        Math.abs(sizeX * moveDir[0]) + Math.abs(sizeY * moveDir[1]) + Math.abs(sizeZ * moveDir[2]) - lip,
      );
      const rawSpeed = parseFiniteNum(getProp(ent.properties, 'speed'));
      const speed = rawSpeed !== undefined && rawSpeed > 0 ? rawSpeed : 100;
      const rawWait = parseFiniteNum(getProp(ent.properties, 'wait'));
      const waitMs = rawWait !== undefined && rawWait < 0 ? -1 : (rawWait && rawWait > 0 ? rawWait : 3) * 1000;
      const spawnflags = Math.trunc(parseFiniteNum(getProp(ent.properties, 'spawnflags')) ?? 0);
      const startOpen = (spawnflags & 1) !== 0;
      const targetname = getProp(ent.properties, 'targetname')?.trim() || undefined;

      const door: BspDoorEntity = {
        id: `door_${doorSeq++}`,
        modelIndex: ent.modelIndex,
        mins,
        maxs,
        origin,
        moveDir,
        travelDist,
        speed,
        lip,
        waitMs,
        startOpen,
      };
      if (targetname) door.targetname = targetname;
      doors.push(door);
    } else if (cn === 'func_breakable' || cn === 'func_explosive') {
      if (ent.modelIndex === undefined || !submodels[ent.modelIndex]) continue;
      const sm = submodels[ent.modelIndex];
      const { mins, maxs, origin } = resolveSubmodelWorldAabb(sm, ent);
      const surf = resolveSubmodelPrimarySurface(sm, view, faceLump, texInfos);
      const explicitTex = getProp(ent.properties, 'texture')?.trim();
      const texture = explicitTex || surf.texture;
      const material = inferBreakableMaterial(texture, ent.properties, surf.hasTransparentFace);
      const rawHealth = parseFiniteNum(getProp(ent.properties, 'health'));
      const defaultHealth = material === 'glass' ? 1 : material === 'crate' || material === 'wood' ? 2 : 3;
      const health = rawHealth !== undefined && rawHealth > 0 ? rawHealth : defaultHealth;
      const targetname = getProp(ent.properties, 'targetname')?.trim() || undefined;

      const brk: BspBreakableEntity = {
        id: `breakable_${breakableSeq++}`,
        modelIndex: ent.modelIndex,
        mins,
        maxs,
        origin,
        health,
        material,
        texture,
      };
      if (targetname) brk.targetname = targetname;
      breakables.push(brk);
    } else if (cn === 'func_model') {
      if (!ent.origin) continue;
      const rawModel = getProp(ent.properties, 'model')?.replace(/\\/g, '/').trim();
      if (!rawModel || rawModel.startsWith('*')) continue;
      const angles: Vec3 = parseVec3(getProp(ent.properties, 'angles')) ?? [
        0,
        ent.angle ?? parseFiniteNum(getProp(ent.properties, 'angle')) ?? 0,
        0,
      ];
      const skin = getProp(ent.properties, 'skin')?.trim() || undefined;
      const rawScale = parseFiniteNum(getProp(ent.properties, 'scale'));
      const scale = rawScale !== undefined && rawScale > 0 ? rawScale : undefined;

      const fm: BspFuncModelEntity = {
        id: `model_${funcModelSeq++}`,
        origin: [ent.origin[0], ent.origin[1], ent.origin[2]],
        angles,
        model: rawModel,
      };
      if (skin) fm.skin = skin;
      if (scale !== undefined) fm.scale = scale;
      funcModels.push(fm);
    } else if (cn === 'info_player_intermission' && !intermission && ent.origin) {
      const angles: Vec3 =
        parseVec3(getProp(ent.properties, 'angles')) ??
        parseVec3(getProp(ent.properties, 'mangle')) ?? [
          0,
          ent.angle ?? parseFiniteNum(getProp(ent.properties, 'angle')) ?? 0,
          0,
        ];
      intermission = {
        origin: [ent.origin[0], ent.origin[1], ent.origin[2]],
        angles,
      };
    } else if (cn === 'target_speaker') {
      if (!ent.origin) continue;
      const noise = (getProp(ent.properties, 'noise') ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .trim();
      if (!noise) continue;
      const rawSpawnflags = parseFiniteNum(getProp(ent.properties, 'spawnflags'));
      const spawnflags = rawSpawnflags !== undefined ? Math.trunc(rawSpawnflags) : 0;
      const rawAttenuation = parseFiniteNum(getProp(ent.properties, 'attenuation'));
      const attenuation = rawAttenuation !== undefined ? rawAttenuation : 1;
      const rawVolume = parseFiniteNum(getProp(ent.properties, 'volume'));
      const volume = rawVolume !== undefined ? Math.max(0, Math.min(1, rawVolume)) : 1;
      speakers.push({
        origin: [ent.origin[0], ent.origin[1], ent.origin[2]],
        noise,
        spawnflags,
        attenuation,
        volume,
      });
    }
  }

  const worldBounds = submodels[0]
    ? { mins: submodels[0].mins, maxs: submodels[0].maxs }
    : { mins: [-1024, -1024, -256] as Vec3, maxs: [1024, 1024, 512] as Vec3 };

  const hasNeutralFlag = flags.some((f) => f.team === 0);
  const gamemodeHint =
    getProp(wp, 'gamemode') === '2' || (flags.length === 1 && hasNeutralFlag) ? 'center_ctf' : 'ctf';

  return {
    name: mapName,
    title,
    source: 'bsp',
    sky,
    gamemodeHint,
    teamColors,
    activeTeamCount,
    bounds: worldBounds,
    faces,
    brushes,
    submodels,
    entities,
    spawns,
    flags,
    bases,
    pickups,
    doors,
    breakables,
    funcModels,
    intermission,
    speakers,
    sunDir,
    sunColor,
    ambientLight,
    lightingLump,
    litFaceCount,
  };
}
