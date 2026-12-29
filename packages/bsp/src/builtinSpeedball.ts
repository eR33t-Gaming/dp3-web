import {
  BspBrush,
  BspBrushSide,
  BspFace,
  BspMapData,
  CONTENTS_SOLID,
  Vec3,
} from './types.js';

interface BoxSpec {
  mins: Vec3;
  maxs: Vec3;
  texture: string;
}

interface RampSpec {
  // Sloped prism rising along +X or -X
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  zBase: number;
  zLow: number;
  zHigh: number;
  riseDir: 1 | -1; // +1 rises toward x1, -1 rises toward x0
  texture: string;
}

function makeBoxBrush(index: number, spec: BoxSpec): { brush: BspBrush; faces: BspFace[] } {
  const [x0, y0, z0] = spec.mins;
  const [x1, y1, z1] = spec.maxs;
  const sides: BspBrushSide[] = [
    { plane: { normal: [1, 0, 0], dist: x1, type: 0 }, surfaceFlags: 0 },
    { plane: { normal: [-1, 0, 0], dist: -x0, type: 0 }, surfaceFlags: 0 },
    { plane: { normal: [0, 1, 0], dist: y1, type: 1 }, surfaceFlags: 0 },
    { plane: { normal: [0, -1, 0], dist: -y0, type: 1 }, surfaceFlags: 0 },
    { plane: { normal: [0, 0, 1], dist: z1, type: 2 }, surfaceFlags: 0 },
    { plane: { normal: [0, 0, -1], dist: -z0, type: 2 }, surfaceFlags: 0 },
  ];

  const quadDefs: { verts: Vec3[]; normal: Vec3; uAxis: Vec3; vAxis: Vec3 }[] = [
    // +Z top
    {
      verts: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]],
      normal: [0, 0, 1],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
    },
    // -Z bottom
    {
      verts: [[x0, y1, z0], [x1, y1, z0], [x1, y0, z0], [x0, y0, z0]],
      normal: [0, 0, -1],
      uAxis: [1, 0, 0],
      vAxis: [0, 1, 0],
    },
    // +X east
    {
      verts: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]],
      normal: [1, 0, 0],
      uAxis: [0, 1, 0],
      vAxis: [0, 0, -1],
    },
    // -X west
    {
      verts: [[x0, y1, z0], [x0, y0, z0], [x0, y0, z1], [x0, y1, z1]],
      normal: [-1, 0, 0],
      uAxis: [0, 1, 0],
      vAxis: [0, 0, -1],
    },
    // +Y north
    {
      verts: [[x1, y1, z0], [x0, y1, z0], [x0, y1, z1], [x1, y1, z1]],
      normal: [0, 1, 0],
      uAxis: [1, 0, 0],
      vAxis: [0, 0, -1],
    },
    // -Y south
    {
      verts: [[x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1]],
      normal: [0, -1, 0],
      uAxis: [1, 0, 0],
      vAxis: [0, 0, -1],
    },
  ];

  const faces: BspFace[] = quadDefs.map((q) => ({
    planeNum: 0,
    side: 0,
    texInfo: 0,
    vertices: q.verts,
    uvs: q.verts.map((v) => [
      v[0] * q.uAxis[0] + v[1] * q.uAxis[1] + v[2] * q.uAxis[2],
      v[0] * q.vAxis[0] + v[1] * q.vAxis[1] + v[2] * q.vAxis[2],
    ]),
    normal: q.normal,
    surfaceFlags: 0,
    texture: spec.texture,
  }));

  return {
    brush: {
      index,
      contents: CONTENTS_SOLID,
      sides,
      mins: [x0, y0, z0],
      maxs: [x1, y1, z1],
    },
    faces,
  };
}

function makeRampBrush(index: number, r: RampSpec): { brush: BspBrush; faces: BspFace[] } {
  const dx = r.x1 - r.x0;
  const dz = r.zHigh - r.zLow;
  const len = Math.hypot(dx, dz);
  // Outward normal of the top slope
  const nx = (-r.riseDir * dz) / len;
  const nz = dx / len;
  const topPoint: Vec3 = r.riseDir === 1 ? [r.x0, r.y0, r.zLow] : [r.x1, r.y0, r.zLow];
  const slopeDist = nx * topPoint[0] + nz * topPoint[2];

  const sides: BspBrushSide[] = [
    { plane: { normal: [1, 0, 0], dist: r.x1, type: 0 }, surfaceFlags: 0 },
    { plane: { normal: [-1, 0, 0], dist: -r.x0, type: 0 }, surfaceFlags: 0 },
    { plane: { normal: [0, 1, 0], dist: r.y1, type: 1 }, surfaceFlags: 0 },
    { plane: { normal: [0, -1, 0], dist: -r.y0, type: 1 }, surfaceFlags: 0 },
    { plane: { normal: [0, 0, -1], dist: -r.zBase, type: 2 }, surfaceFlags: 0 },
    { plane: { normal: [0, 0, 1], dist: r.zHigh, type: 2 }, surfaceFlags: 0 },
    { plane: { normal: [nx, 0, nz], dist: slopeDist, type: 3 }, surfaceFlags: 0 },
  ];

  const zAtX0 = r.riseDir === 1 ? r.zLow : r.zHigh;
  const zAtX1 = r.riseDir === 1 ? r.zHigh : r.zLow;

  const slopeVerts: Vec3[] = [
    [r.x0, r.y0, zAtX0],
    [r.x1, r.y0, zAtX1],
    [r.x1, r.y1, zAtX1],
    [r.x0, r.y1, zAtX0],
  ];
  const sideNorth: Vec3[] = [
    [r.x1, r.y1, r.zBase],
    [r.x0, r.y1, r.zBase],
    [r.x0, r.y1, zAtX0],
    [r.x1, r.y1, zAtX1],
  ];
  const sideSouth: Vec3[] = [
    [r.x0, r.y0, r.zBase],
    [r.x1, r.y0, r.zBase],
    [r.x1, r.y0, zAtX1],
    [r.x0, r.y0, zAtX0],
  ];
  const highEnd: Vec3[] =
    r.riseDir === 1
      ? [
          [r.x1, r.y0, r.zBase],
          [r.x1, r.y1, r.zBase],
          [r.x1, r.y1, r.zHigh],
          [r.x1, r.y0, r.zHigh],
        ]
      : [
          [r.x0, r.y1, r.zBase],
          [r.x0, r.y0, r.zBase],
          [r.x0, r.y0, r.zHigh],
          [r.x0, r.y1, r.zHigh],
        ];

  const makeFace = (verts: Vec3[], normal: Vec3): BspFace => ({
    planeNum: 0,
    side: 0,
    texInfo: 0,
    vertices: verts,
    uvs: verts.map((v) => [v[0] + v[1], v[2]]),
    normal,
    surfaceFlags: 0,
    texture: r.texture,
  });

  const faces: BspFace[] = [
    makeFace(slopeVerts, [nx, 0, nz]),
    makeFace(sideNorth, [0, 1, 0]),
    makeFace(sideSouth, [0, -1, 0]),
    makeFace(highEnd, [r.riseDir, 0, 0]),
  ];

  return {
    brush: {
      index,
      contents: CONTENTS_SOLID,
      sides,
      mins: [r.x0, r.y0, r.zBase],
      maxs: [r.x1, r.y1, r.zHigh],
    },
    faces,
  };
}

/**
 * Clean-room standalone Speedball Cup arena (no retail DP2 files required).
 * Uses authentic Quake 2 / DP2 scale (1 unit ≈ 1 inch; player 32x32x56) with
 * ramp-slide jump ramps, elevated flag bases, center 50-yard X bunker, and
 * mirrored snake + Dorito lanes.
 */
export function buildBuiltinSpeedballMap(): BspMapData {
  const boxes: BoxSpec[] = [
    // Arena turf floor
    { mins: [-1280, -768, -64], maxs: [1280, 768, 0], texture: 'builtin/turf' },
    // Perimeter arena walls
    { mins: [-1312, -768, 0], maxs: [-1280, 768, 320], texture: 'builtin/wall' },
    { mins: [1280, -768, 0], maxs: [1312, 768, 320], texture: 'builtin/wall' },
    { mins: [-1280, -800, 0], maxs: [1280, -768, 320], texture: 'builtin/wall' },
    { mins: [-1280, 768, 0], maxs: [1280, 800, 320], texture: 'builtin/wall' },

    // Team 1 (Purple / West) & Team 2 (Blue / East) elevated flag decks
    { mins: [-1200, -240, 0], maxs: [-980, 240, 72], texture: 'builtin/concrete' },
    { mins: [980, -240, 0], maxs: [1200, 240, 72], texture: 'builtin/concrete' },
    // Base chest-high battlements
    { mins: [-996, -240, 72], maxs: [-980, -80, 114], texture: 'builtin/wood' },
    { mins: [-996, 80, 72], maxs: [-980, 240, 114], texture: 'builtin/wood' },
    { mins: [980, -240, 72], maxs: [996, -80, 114], texture: 'builtin/wood' },
    { mins: [980, 80, 72], maxs: [996, 240, 114], texture: 'builtin/wood' },

    // Center 50-yard X bunker (iconic speedball centerpiece)
    { mins: [-64, -132, 0], maxs: [64, 132, 84], texture: 'builtin/bunker_center' },
    { mins: [-144, -44, 0], maxs: [144, 44, 56], texture: 'builtin/bunker_center' },

    // Mirrored mid-field barrels & crates
    { mins: [-440, -110, 0], maxs: [-360, 110, 76], texture: 'builtin/bunker_team1' },
    { mins: [360, -110, 0], maxs: [440, 110, 76], texture: 'builtin/bunker_team2' },

    // North snake lane bunkers (crouch-slide height = 44u, stand cover = 68u)
    { mins: [-700, 340, 0], maxs: [-540, 420, 68], texture: 'builtin/crate' },
    { mins: [-300, 440, 0], maxs: [-120, 512, 46], texture: 'builtin/bunker_team1' },
    { mins: [-64, 480, 0], maxs: [64, 560, 52], texture: 'builtin/bunker_center' },
    { mins: [120, 440, 0], maxs: [300, 512, 46], texture: 'builtin/bunker_team2' },
    { mins: [540, 340, 0], maxs: [700, 420, 68], texture: 'builtin/crate' },

    // South Dorito / tower lane bunkers
    { mins: [-700, -420, 0], maxs: [-540, -340, 68], texture: 'builtin/crate' },
    { mins: [-320, -520, 0], maxs: [-200, -380, 88], texture: 'builtin/bunker_team1' },
    { mins: [-52, -540, 0], maxs: [52, -420, 72], texture: 'builtin/bunker_center' },
    { mins: [200, -520, 0], maxs: [320, -380, 88], texture: 'builtin/bunker_team2' },
    { mins: [540, -420, 0], maxs: [700, -340, 68], texture: 'builtin/crate' },

    // Double-jump skill crates near spawn flanks
    { mins: [-860, 480, 0], maxs: [-760, 580, 52], texture: 'builtin/wood' },
    { mins: [760, 480, 0], maxs: [860, 580, 52], texture: 'builtin/wood' },
    { mins: [-860, -580, 0], maxs: [-760, -480, 52], texture: 'builtin/wood' },
    { mins: [760, -580, 0], maxs: [860, -480, 52], texture: 'builtin/wood' },
  ];

  // Authentic DP2 ramp-slide access ramps up to both flag decks + center launch ramps
  const ramps: RampSpec[] = [
    { x0: -980, x1: -820, y0: -76, y1: 76, zBase: 0, zLow: 0, zHigh: 72, riseDir: -1, texture: 'builtin/concrete' },
    { x0: 820, x1: 980, y0: -76, y1: 76, zBase: 0, zLow: 0, zHigh: 72, riseDir: 1, texture: 'builtin/concrete' },
    { x0: -260, x1: -144, y0: -44, y1: 44, zBase: 0, zLow: 0, zHigh: 56, riseDir: 1, texture: 'builtin/wood' },
    { x0: 144, x1: 260, y0: -44, y1: 44, zBase: 0, zLow: 0, zHigh: 56, riseDir: -1, texture: 'builtin/wood' },
  ];

  const brushes: BspBrush[] = [];
  const faces: BspFace[] = [];
  let idx = 0;

  for (const box of boxes) {
    const built = makeBoxBrush(idx++, box);
    brushes.push(built.brush);
    faces.push(...built.faces);
  }
  for (const ramp of ramps) {
    const built = makeRampBrush(idx++, ramp);
    brushes.push(built.brush);
    faces.push(...built.faces);
  }

  return {
    name: 'builtin_speedball',
    title: 'eR33t Cup Arena (Clean-Room Speedball)',
    source: 'builtin',
    sky: 'dusk',
    gamemodeHint: 'ctf',
    teamColors: { 1: 'purple', 2: 'blue' },
    activeTeamCount: 2,
    bounds: { mins: [-1312, -800, -64], maxs: [1312, 800, 384] },
    faces,
    brushes,
    submodels: [],
    entities: [],
    spawns: [
      { origin: [-1120, -160, 104], yaw: 0, team: 1 },
      { origin: [-1120, 0, 104], yaw: 0, team: 1 },
      { origin: [-1120, 160, 104], yaw: 0, team: 1 },
      { origin: [-1040, -340, 32], yaw: 0, team: 1 },
      { origin: [-1040, 340, 32], yaw: 0, team: 1 },
      { origin: [1120, -160, 104], yaw: Math.PI, team: 2 },
      { origin: [1120, 0, 104], yaw: Math.PI, team: 2 },
      { origin: [1120, 160, 104], yaw: Math.PI, team: 2 },
      { origin: [1040, -340, 32], yaw: Math.PI, team: 2 },
      { origin: [1040, 340, 32], yaw: Math.PI, team: 2 },
    ],
    flags: [
      { id: 'flag_t1', origin: [-1080, 0, 96], team: 1 },
      { id: 'flag_t2', origin: [1080, 0, 96], team: 2 },
    ],
    bases: [
      { team: 1, mins: [-1200, -240, 64], maxs: [-980, 240, 192], center: [-1080, 0, 100] },
      { team: 2, mins: [980, -240, 64], maxs: [1200, 240, 192], center: [1080, 0, 100] },
    ],
    pickups: [
      { id: 'p_cocker_1', kind: 'marker', subtype: 'autococker', origin: [-900, 200, 24] },
      { id: 'p_mag_1', kind: 'marker', subtype: 'automag', origin: [-900, -200, 24] },
      { id: 'p_cocker_2', kind: 'marker', subtype: 'autococker', origin: [900, 200, 24] },
      { id: 'p_mag_2', kind: 'marker', subtype: 'automag', origin: [900, -200, 24] },
      { id: 'p_mid_mag', kind: 'marker', subtype: 'automag', origin: [0, 0, 88] },
      { id: 'p_steel_n', kind: 'barrel', subtype: 'steel', origin: [0, 440, 24] },
      { id: 'p_steel_s', kind: 'barrel', subtype: 'steel', origin: [0, -380, 24] },
      { id: 'p_hopper_1', kind: 'hopper', subtype: '300', origin: [-620, 0, 24] },
      { id: 'p_hopper_2', kind: 'hopper', subtype: '300', origin: [620, 0, 24] },
      { id: 'p_ammo_1', kind: 'ammo', subtype: '200', origin: [-440, 220, 24] },
      { id: 'p_ammo_2', kind: 'ammo', subtype: '200', origin: [440, -220, 24] },
      { id: 'p_co2_1', kind: 'co2', subtype: '20oz', origin: [-440, -220, 24] },
      { id: 'p_co2_2', kind: 'co2', subtype: '20oz', origin: [440, 220, 24] },
      { id: 'p_gren_1', kind: 'grenade', subtype: 'paint', origin: [-220, 260, 24] },
      { id: 'p_gren_2', kind: 'grenade', subtype: 'paint', origin: [220, -260, 24] },
    ],
    doors: [],
    breakables: [],
    funcModels: [],
    intermission: { origin: [0, -680, 260], angles: [20, 90, 0] },
    speakers: [],
    sunDir: [-0.62, -0.42, 0.66],
    sunColor: [1.0, 0.88, 0.72],
    ambientLight: 28,
  };
}
