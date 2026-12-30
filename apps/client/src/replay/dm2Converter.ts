import {
  DEFAULT_TEAM_COLORS,
  getTeamColor,
  type TeamColor,
  type TeamColorsMap,
  type TeamId,
  type TeamScoresMap,
  type Vec3,
} from '@dp3/bsp';
import {
  DEFAULT_ROOM_SETTINGS,
  DUCK_EYE_Z,
  STAND_EYE_Z,
  type BarrelId,
  type FlagSnapshot,
  type GameMode,
  type GrenadeEvent,
  type MarkerId,
  type PlayerSnapshot,
  type ProjectileKind,
  type ProjectileSnapshot,
  type RosterSlotMeta,
  type ShotEvent,
  type SmokeCloudSnapshot,
  type SplatEvent,
  type WorldSnapshot,
  encodeBinarySnapshot,
} from '@dp3/sim';
import {
  DEMO_FORMAT_VERSION,
  DEMO_FRAME_HEADER_BYTES,
  type DemoFrameRecord,
  type DemoHeader,
  type DemoKeyframeEntry,
  type DemoMarker,
  type ParsedDemo,
  decodeDemoContainer,
  isDp3DemoBuffer,
} from './demoFormat.js';
import {
  DM2_CS,
  DM2_EF,
  DM2_FRAME_INTERVAL_MS,
  DM2_GAME_EVENT,
  DM2_PMF,
  DM2_PM_TYPE,
  DM2_PRINT,
  DM2_STAT,
  DM2_TE,
  type Dm2ConfigstringUpdate,
  type Dm2EntityState,
  type Dm2MuzzleFlash,
  type Dm2Print,
  type Dm2Segment,
  type Dm2Sound,
  type Dm2TempEntity,
  type ParseDm2Options,
  type ParsedDm2,
  decodeDp2ChatPrint,
  decodeDp2PaintColor,
  decodeDp2PlayerSkin,
  decodeDp2ScoreData,
  decodeDp2TeamColors,
  extractDm2MapName,
  formatDp2EventPrint,
  isDm2Buffer,
  parseDm2,
  stripDp2FormatCodes,
} from './dm2Parser.js';

const DEG2RAD = Math.PI / 180;
const DEFAULT_DM2_KEYFRAME_INTERVAL = 16;
const TELEPORT_VELOCITY_SNAP_DIST = 384;
const SMOKE_CLOUD_TTL_MS = 7500;
const SMOKE_CLOUD_MAX_RADIUS = 132;
const SMOKE_CLUSTER_DIST_SQ = 110 * 110;
const MAX_SMOKE_CLOUDS = 16;
const FLAG_DROPPED_HOME_DIST = 64;
const MARKER_SOUND_DEDUP_MS = 500;
const GRENADE_DETONATE_DEDUP_DIST = 160;
const GRENADE_DETONATE_DEDUP_MS = 1200;
const WORLD_SPLAT_SOUND_DEDUP_DIST = 64;
const MAX_SHOTS_PER_FRAME = 24;
const MAX_SPLATS_PER_FRAME = 48;
const MAX_GRENADE_EVENTS_PER_FRAME = 16;

/** Maximum plausible airborne paintball velocity in Quake II units/sec (420u per 100ms frame). */
export const DM2_MAX_PROJECTILE_SPEED_UPS = 4200;
/** Maximum plausible airborne paintball displacement per 10 Hz frame in Quake II units. */
export const DM2_MAX_PROJECTILE_STEP_DIST = 420;

export interface Dm2ConvertOptions {
  /** Override segment index (defaults to `parsed.primarySegmentIndex`). */
  segmentIndex?: number;
  /** Optional original filename stored in `DemoHeader.sourceFilename`. */
  filename?: string;
  /** Keyframe index interval for O(1) seek (default `16`, i.e. 1.6s at 10 Hz). */
  keyframeInterval?: number;
  /** Optional safety cap on converted frames. */
  maxFrames?: number;
}

/** Maps a DP2 weapon/viewmodel/worldmodel/sound path (e.g. `"models/weapons/v_autoc/tris.md2"` or `"guns/acock1.wav"`) to a DP3 `MarkerId`. */
export function inferMarkerFromModelPath(modelPath: string | undefined): MarkerId | null {
  if (!modelPath) return null;
  const s = modelPath.toLowerCase();
  if (s.includes('autom') || s.includes('guns/mag')) return 'automag';
  if (s.includes('autoc') || s.includes('acock')) return 'autococker';
  if (s.includes('carbine') || s.includes('68carb')) return 'carbine';
  if (s.includes('spyder')) return 'spyder';
  if (s.includes('vm68')) return 'vm68';
  if (s.includes('sting')) return 'stingray';
  if (s.includes('trrac')) return 'trracer';
  if (s.includes('pgp')) return 'pgp';
  return null;
}

/** Infers DP3 `GameMode` from DP2 `CS_GAMETYPE` (e.g. `"Gametype: 2"` or `"2"`) and flag presence. */
export function inferGameModeFromDm2(gametypeRaw: string | undefined, hasFlags: boolean): GameMode {
  if (gametypeRaw) {
    const clean = stripDp2FormatCodes(gametypeRaw).toLowerCase();
    if (clean.includes('elim') || clean.includes('deathmatch')) return 'elim';
    if (clean.includes('1v1') || clean.includes('duel')) return 'duel';
    if (clean.includes('ctf') || clean.includes('siege') || clean.includes('pong') || clean.includes('koth')) {
      return 'ctf';
    }
    const match = clean.match(/(\d+)/);
    if (match) {
      const code = Number(match[1]);
      // DP2 gametypes: 1=DM, 2=CTF, 3=Siege, 4=KOTH, 5=Elim, 6=Pong
      if (code === 1 || code === 5) return 'elim';
      return 'ctf';
    }
  }
  return hasFlags ? 'ctf' : 'elim';
}

function parseColorFromImageName(imgName: string | undefined): TeamColor | null {
  if (!imgName) return null;
  const s = imgName.toLowerCase();
  if (s.includes('red')) return 'red';
  if (s.includes('blue')) return 'blue';
  if (s.includes('purp')) return 'purple';
  if (s.includes('yell')) return 'yellow';
  return null;
}

/**
 * Maps DP2 `models/items/flag/tris.md2` entity `skinNum` values to team colors:
 * `0 -> 'neutral'`, `1 -> 'red'`, `2 -> 'blue'`, `5 -> 'purple'`, `8 -> 'yellow'`.
 */
export function resolveDm2FlagColorFromSkinNum(skinNum: number): TeamColor | 'neutral' | null {
  if (!Number.isInteger(skinNum)) return null;
  switch (skinNum) {
    case 0:
      return 'neutral';
    case 1:
      return 'red';
    case 2:
      return 'blue';
    case 5:
      return 'purple';
    case 8:
      return 'yellow';
    default:
      return null;
  }
}

function parseExplicitFlagColorFromModelPath(
  modelPath: string | undefined,
): TeamColor | 'neutral' | 'generic' | null {
  if (!modelPath) return null;
  const s = modelPath.toLowerCase();
  if (!s.includes('flag')) return null;
  if (s.includes('flag1') || s.includes('red')) return 'red';
  if (s.includes('flag2') || s.includes('blue')) return 'blue';
  if (s.includes('flag3') || s.includes('purple')) return 'purple';
  if (s.includes('flag4') || s.includes('yellow')) return 'yellow';
  if (s.includes('flag0') || s.includes('neutral') || s.includes('white')) return 'neutral';
  return 'generic';
}

function resolveWorldFlagColor(
  modelPath: string | undefined,
  skinNum: number,
): TeamColor | 'neutral' | null {
  const pathKind = parseExplicitFlagColorFromModelPath(modelPath);
  if (pathKind === null) return null;
  if (pathKind === 'generic') {
    return resolveDm2FlagColorFromSkinNum(skinNum) ?? 'neutral';
  }
  return pathKind;
}

function clampProjectileVelocity(
  vx: number,
  vy: number,
  vz: number,
): [number, number, number] {
  if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
    return [0, 0, 0];
  }
  const speed = Math.hypot(vx, vy, vz);
  if (!Number.isFinite(speed) || speed > DM2_MAX_PROJECTILE_SPEED_UPS) {
    return [0, 0, 0];
  }
  if (speed <= 0) return [0, 0, 0];
  // Guarantee post-binaryCodec (0.5 u/s int16 quantization) speed stays strictly <= 4200 u/s
  const qx = Math.round(vx * 2) * 0.5;
  const qy = Math.round(vy * 2) * 0.5;
  const qz = Math.round(vz * 2) * 0.5;
  if (Math.hypot(qx, qy, qz) > DM2_MAX_PROJECTILE_SPEED_UPS) {
    const scale = (DM2_MAX_PROJECTILE_SPEED_UPS - 0.5) / speed;
    return [vx * scale, vy * scale, vz * scale];
  }
  return [vx, vy, vz];
}

function colorFromPaintballSkin(skinNum: number): TeamColor {
  const idx = skinNum & 0x03;
  if (idx === 0) return 'red';
  if (idx === 1) return 'blue';
  if (idx === 2) return 'purple';
  return 'yellow';
}

function isEntityCrouching(ent: Dm2EntityState): boolean {
  // Quake II / DP2 player crouch animation frames: crstnd01..crdeath5 (135..177)
  if (ent.frame >= 135 && ent.frame <= 177) return true;
  // Secondary check: Q2 packed solid bbox (standing ~6160 vs crouched ~4194 / zu < 20)
  if (ent.solid > 0 && ent.solid !== 31) {
    const zu = ((ent.solid >>> 10) & 63) - 32;
    if (zu < 0 && ent.frame >= 120 && ent.frame <= 180) return true;
  }
  return false;
}

function isEntityDeadPose(ent: Dm2EntityState): boolean {
  // Quake II / DP2 death animation frames: death101..death308 (178..197) or non-solid body
  return ent.solid === 0 || ent.frame >= 178;
}

function clampTeamId(raw: number, activeTeamCount: 2 | 4): TeamId {
  if (raw === 2) return 2;
  if (raw === 3 && activeTeamCount === 4) return 3;
  if (raw === 4 && activeTeamCount === 4) return 4;
  return 1;
}

interface ClientTrackState {
  clientIndex: number;
  slot: number; // 1-based for binaryCodec
  id: string;
  name: string;
  team: TeamId;
  hasExplicitTeam: boolean;
  isObserver: boolean;
  alive: boolean;
  hasFlag: boolean;
  carryingFlagId: string | null;
  marker: MarkerId;
  barrel: BarrelId;
  kills: number;
  deaths: number;
  captures: number;
  pingMs: number;
  lastOrigin: Vec3 | null;
  lastSeenTimeMs: number;
  velocity: Vec3;
  everActive: boolean;
}

interface ActiveSmokeCloud {
  id: number;
  origin: Vec3;
  team: TeamId;
  color: TeamColor;
  spawnTimeMs: number;
  expireTimeMs: number;
}

interface CanonicalFlagSlot {
  id: string;
  team: 0 | TeamId;
  color: TeamColor | 'neutral';
  sortKey: number;
  homeOrigin: Vec3;
  hasWorldHome: boolean;
  lastOrigin: Vec3;
  lastState: FlagSnapshot['state'];
  lastCarrierId: string | null;
}

interface PrevProjectileTrack {
  origin: Vec3;
  timeMs: number;
  kind: ProjectileKind;
}

function resolveSegmentTeams(
  seg: Dm2Segment,
  segFrames: ParsedDm2['frames'],
  segPrints: Dm2Print[],
  allConfigstrings: Readonly<Record<number, string>>,
): {
  teamColors: TeamColorsMap;
  allTeamColors: TeamColor[];
  activeTeamCount: 2 | 4;
  colorToTeamId: Map<TeamColor, TeamId>;
} {
  // 1. Decode team colors from CS_TEAMINDEXES
  const csColors = decodeDp2TeamColors(
    allConfigstrings[DM2_CS.TEAMINDEXES] ?? seg.initialConfigstrings[DM2_CS.TEAMINDEXES],
  );

  // 2. Inspect playerState.stats[DM2_STAT.PB_TEAM1..4] across sampled frames to identify truly active teams!
  const statColors: Array<TeamColor | null> = [null, null, null, null];
  const sampleStride = Math.max(1, Math.floor(segFrames.length / 40));
  for (let i = 0; i < segFrames.length; i += sampleStride) {
    const stats = segFrames[i].playerState.stats;
    const slots = [DM2_STAT.PB_TEAM1, DM2_STAT.PB_TEAM2, DM2_STAT.PB_TEAM3, DM2_STAT.PB_TEAM4];
    for (let t = 0; t < 4; t++) {
      if (statColors[t]) continue;
      const imgIdx = stats[slots[t]];
      if (imgIdx > 0) {
        const imgName = allConfigstrings[DM2_CS.IMAGES + imgIdx] ?? seg.initialConfigstrings[DM2_CS.IMAGES + imgIdx];
        const parsedColor = parseColorFromImageName(imgName);
        if (parsedColor) statColors[t] = parsedColor;
      }
    }
    if (statColors[0] && statColors[1] && statColors[2] && statColors[3]) break;
  }

  // 3. Detect if teams 3 or 4 ever appear in scoreData, stats, or scores
  let sawTeam3Or4 = Boolean(statColors[2] || statColors[3]);
  if (!sawTeam3Or4) {
    for (let i = 0; i < segFrames.length; i += sampleStride) {
      const st = segFrames[i].playerState.stats;
      if (
        st[DM2_STAT.SCORE_TEAM3] > 0 ||
        st[DM2_STAT.SCORE_TEAM4] > 0 ||
        st[DM2_STAT.ALIVE_TEAM3] > 0 ||
        st[DM2_STAT.ALIVE_TEAM4] > 0
      ) {
        sawTeam3Or4 = true;
        break;
      }
    }
  }
  if (!sawTeam3Or4) {
    for (let i = 0; i < segPrints.length; i++) {
      if (segPrints[i].level !== DM2_PRINT.SCOREDATA) continue;
      const entries = decodeDp2ScoreData(segPrints[i].text);
      for (let j = 0; j < entries.length; j++) {
        if (entries[j].team === 3 || entries[j].team === 4) {
          sawTeam3Or4 = true;
          break;
        }
      }
      if (sawTeam3Or4) break;
    }
  }

  // 4. Also check skin color hints across players if CS_TEAMINDEXES & stats were sparse (e.g. synthetic demos)
  const skinColorSet = new Set<TeamColor>();
  for (let c = 0; c < 64; c++) {
    const raw = allConfigstrings[DM2_CS.PLAYERSKINS + c] ?? seg.initialConfigstrings[DM2_CS.PLAYERSKINS + c];
    if (!raw) continue;
    const hint = decodeDp2PlayerSkin(raw).teamColorHint;
    if (hint) skinColorSet.add(hint);
  }
  if (skinColorSet.size >= 3) {
    sawTeam3Or4 = true;
  }

  const skinColorArr = Array.from(skinColorSet);
  const c1: TeamColor = statColors[0] ?? csColors[0] ?? skinColorArr[0] ?? DEFAULT_TEAM_COLORS[1];
  const fallback2 = c1 === 'blue' ? 'red' : 'blue';
  const c2: TeamColor =
    statColors[1] ??
    (csColors[1] && csColors[1] !== c1 ? csColors[1] : undefined) ??
    skinColorArr.find((c) => c !== c1) ??
    fallback2;

  const activeTeamCount: 2 | 4 = sawTeam3Or4 ? 4 : 2;
  const teamColors: TeamColorsMap = { 1: c1, 2: c2 };
  const allTeamColors: TeamColor[] = [c1, c2];

  if (activeTeamCount === 4) {
    const used = new Set<TeamColor>([c1, c2]);
    const remaining: TeamColor[] = (['red', 'blue', 'purple', 'yellow'] as TeamColor[]).filter(
      (c) => !used.has(c),
    );
    const c3: TeamColor =
      statColors[2] ??
      (csColors[2] && !used.has(csColors[2]) ? csColors[2] : undefined) ??
      skinColorArr.find((c) => !used.has(c)) ??
      remaining[0] ??
      DEFAULT_TEAM_COLORS[3];
    used.add(c3);
    const remaining4 = (['red', 'blue', 'purple', 'yellow'] as TeamColor[]).filter((c) => !used.has(c));
    const c4: TeamColor =
      statColors[3] ??
      (csColors[3] && !used.has(csColors[3]) ? csColors[3] : undefined) ??
      skinColorArr.find((c) => !used.has(c)) ??
      remaining4[0] ??
      DEFAULT_TEAM_COLORS[4];

    teamColors[3] = c3;
    teamColors[4] = c4;
    allTeamColors.push(c3, c4);
  }

  const colorToTeamId = new Map<TeamColor, TeamId>();
  colorToTeamId.set(teamColors[1], 1);
  colorToTeamId.set(teamColors[2], 2);
  if (teamColors[3]) colorToTeamId.set(teamColors[3], 3);
  if (teamColors[4]) colorToTeamId.set(teamColors[4], 4);

  return { teamColors, allTeamColors, activeTeamCount, colorToTeamId };
}

/**
 * Converts a decoded Quake II / DP2 Protocol-34 `ParsedDm2` stream (10 Hz classic frames)
 * into a native DP3-Web `ParsedDemo` (`DemoHeader`, binary-encoded `DemoFrameRecord[]`,
 * O(1) keyframe index, and timeline `DemoMarker[]`) ready for 180 Hz interpolated playback
 * inside `DemoPlayer` and `createDemoStudio()`.
 */
export function convertDm2ToParsedDemo(
  parsed: ParsedDm2,
  options: Dm2ConvertOptions = {},
): ParsedDemo {
  const segIdx =
    options.segmentIndex !== undefined &&
    options.segmentIndex >= 0 &&
    options.segmentIndex < parsed.segments.length
      ? options.segmentIndex
      : parsed.primarySegmentIndex;

  const seg: Dm2Segment | undefined = parsed.segments[segIdx];
  const rawFrames = parsed.frames.filter((f) => f.segmentIndex === segIdx);
  const frameCap =
    options.maxFrames !== undefined && Number.isFinite(options.maxFrames) && options.maxFrames > 0
      ? Math.min(rawFrames.length, Math.floor(options.maxFrames))
      : rawFrames.length;
  const segFrames = frameCap < rawFrames.length ? rawFrames.slice(0, frameCap) : rawFrames;

  const segConfigUpdates = parsed.configstringUpdates.filter((u) => u.segmentIndex === segIdx);
  const segTempEntities = parsed.tempEntities.filter((t) => t.segmentIndex === segIdx);
  const segPrints = parsed.prints.filter((p) => p.segmentIndex === segIdx);
  const segMuzzleFlashes = parsed.muzzleFlashes.filter((m) => m.segmentIndex === segIdx);
  const segSounds = parsed.sounds.filter((s) => s.segmentIndex === segIdx);

  const liveCs: Record<number, string> = seg
    ? { ...seg.initialConfigstrings }
    : { ...parsed.configstrings };
  const finalCs: Record<number, string> = seg
    ? { ...seg.configstrings }
    : { ...parsed.configstrings };

  const mapPath = seg?.mapPath || finalCs[DM2_CS.MODELS + 1] || '';
  const mapName =
    seg?.mapName ||
    parsed.mapName ||
    extractDm2MapName(mapPath) ||
    'pbcup';
  const rawTitle = seg?.serverData.cleanLevelName || parsed.serverData?.cleanLevelName || mapName;
  const mapTitle = rawTitle.replace(/\s+/g, ' ').trim() || mapName;
  const povClientIndex = seg?.serverData.playerNum ?? parsed.serverData?.playerNum ?? 0;

  // Resolve 2-team vs 4-team colors cleanly across CS_TEAMINDEXES, stats, scoreData, and skins
  const { teamColors, allTeamColors, activeTeamCount, colorToTeamId } = seg
    ? resolveSegmentTeams(seg, segFrames, segPrints, finalCs)
    : {
        teamColors: { 1: DEFAULT_TEAM_COLORS[1], 2: DEFAULT_TEAM_COLORS[2] } as TeamColorsMap,
        allTeamColors: [DEFAULT_TEAM_COLORS[1], DEFAULT_TEAM_COLORS[2]] as TeamColor[],
        activeTeamCount: 2 as const,
        colorToTeamId: new Map<TeamColor, TeamId>([
          [DEFAULT_TEAM_COLORS[1], 1],
          [DEFAULT_TEAM_COLORS[2], 2],
        ]),
      };

  // Detect flag models & world flag entities upfront for mode inference & stable flag IDs
  const hasFlagModels = Object.keys(finalCs).some((k) => {
    const idx = Number(k);
    return idx >= DM2_CS.MODELS + 1 && idx < DM2_CS.MODELS + 256 && finalCs[idx].toLowerCase().includes('flag');
  });
  const mode = inferGameModeFromDm2(
    finalCs[DM2_CS.GAMETYPE] ?? liveCs[DM2_CS.GAMETYPE],
    hasFlagModels,
  );

  // Pre-bucket per-frame updates & events in O(N) keyed by global `frameIndex`
  const csUpdatesByFrame = new Map<number, Dm2ConfigstringUpdate[]>();
  for (let i = 0; i < segConfigUpdates.length; i++) {
    const u = segConfigUpdates[i];
    let list = csUpdatesByFrame.get(u.frameIndex);
    if (!list) {
      list = [];
      csUpdatesByFrame.set(u.frameIndex, list);
    }
    list.push(u);
  }

  const teByFrame = new Map<number, Dm2TempEntity[]>();
  for (let i = 0; i < segTempEntities.length; i++) {
    const te = segTempEntities[i];
    let list = teByFrame.get(te.frameIndex);
    if (!list) {
      list = [];
      teByFrame.set(te.frameIndex, list);
    }
    list.push(te);
  }

  const printsByFrame = new Map<number, Dm2Print[]>();
  for (let i = 0; i < segPrints.length; i++) {
    const pr = segPrints[i];
    let list = printsByFrame.get(pr.frameIndex);
    if (!list) {
      list = [];
      printsByFrame.set(pr.frameIndex, list);
    }
    list.push(pr);
  }

  const flashesByFrame = new Map<number, Dm2MuzzleFlash[]>();
  for (let i = 0; i < segMuzzleFlashes.length; i++) {
    const mf = segMuzzleFlashes[i];
    let list = flashesByFrame.get(mf.frameIndex);
    if (!list) {
      list = [];
      flashesByFrame.set(mf.frameIndex, list);
    }
    list.push(mf);
  }

  const soundsByFrame = new Map<number, Dm2Sound[]>();
  for (let i = 0; i < segSounds.length; i++) {
    const snd = segSounds[i];
    let list = soundsByFrame.get(snd.frameIndex);
    if (!list) {
      list = [];
      soundsByFrame.set(snd.frameIndex, list);
    }
    list.push(snd);
  }

  // Client tracking registry (1-based `slot = clientIndex + 1` required by binaryCodec!)
  const clients = new Map<number, ClientTrackState>();
  const playerIdToSlot = new Map<string, number>();

  const ensureClient = (clientIndex: number): ClientTrackState => {
    let st = clients.get(clientIndex);
    if (!st) {
      const slot = clientIndex + 1;
      const id = `dm2_p${clientIndex}`;
      const rawSkin = liveCs[DM2_CS.PLAYERSKINS + clientIndex] ?? finalCs[DM2_CS.PLAYERSKINS + clientIndex];
      const info = rawSkin ? decodeDp2PlayerSkin(rawSkin) : null;
      const hintTeam = info?.teamColorHint ? colorToTeamId.get(info.teamColorHint) : undefined;
      st = {
        clientIndex,
        slot,
        id,
        name: info?.name || `Player ${clientIndex + 1}`,
        team: hintTeam ?? ((clientIndex % 2 === 0 ? 1 : 2) as TeamId),
        hasExplicitTeam: hintTeam !== undefined,
        isObserver: info?.skin.toLowerCase() === 'null' && hintTeam === undefined,
        alive: true,
        hasFlag: false,
        carryingFlagId: null,
        marker: 'autococker',
        barrel: 'chrome',
        kills: 0,
        deaths: 0,
        captures: 0,
        pingMs: 0,
        lastOrigin: null,
        lastSeenTimeMs: -1,
        velocity: [0, 0, 0],
        everActive: false,
      };
      clients.set(clientIndex, st);
      playerIdToSlot.set(id, slot);
    }
    return st;
  };

  const applyPlayerSkinCs = (clientIndex: number, raw: string): void => {
    const st = ensureClient(clientIndex);
    const info = decodeDp2PlayerSkin(raw);
    if (info.name) st.name = info.name;
    if (info.teamColorHint) {
      const mapped = colorToTeamId.get(info.teamColorHint);
      if (mapped) {
        st.team = mapped;
        st.hasExplicitTeam = true;
        st.isObserver = false;
      }
    } else if (info.skin.toLowerCase() === 'null') {
      st.isObserver = true;
    }
  };

  // Seed initial clients from startup CS_PLAYERSKINS
  for (let c = 0; c < 256; c++) {
    const raw = liveCs[DM2_CS.PLAYERSKINS + c];
    if (raw) applyPlayerSkinCs(c, raw);
  }
  ensureClient(povClientIndex);

  // Build deterministic fixed-slot `canonicalFlags` aligned with `teamColors` BEFORE Frame 0
  // so `binaryCodec` positional slot indices (`ctx.flagIds[i]`) NEVER mislabel flags across PVS changes!
  const canonicalFlags: CanonicalFlagSlot[] = [];
  const flagSlotById = new Map<string, number>();

  const colorSortOrder: Record<TeamColor | 'neutral', number> = {
    red: 10,
    blue: 11,
    purple: 12,
    yellow: 13,
    neutral: 5,
  };

  const canonicalIdForFlag = (
    color: TeamColor | 'neutral',
  ): { id: string; team: 0 | TeamId; sortKey: number } => {
    if (color === 'neutral') {
      return { id: 'flag_neutral', team: 0, sortKey: 5 };
    }
    const mappedTeam = colorToTeamId.get(color);
    if (mappedTeam !== undefined) {
      return { id: `flag_${color}`, team: mappedTeam, sortKey: mappedTeam };
    }
    return { id: `flag_${color}`, team: 0, sortKey: colorSortOrder[color] };
  };

  const registerCanonicalFlag = (
    color: TeamColor | 'neutral',
    origin: Vec3,
    isWorldStand: boolean,
  ): CanonicalFlagSlot => {
    const { id, team, sortKey } = canonicalIdForFlag(color);
    const existingIdx = flagSlotById.get(id);
    if (existingIdx !== undefined) {
      const slot = canonicalFlags[existingIdx];
      if (isWorldStand && !slot.hasWorldHome) {
        slot.homeOrigin = [origin[0], origin[1], origin[2]];
        slot.lastOrigin = [origin[0], origin[1], origin[2]];
        slot.hasWorldHome = true;
      }
      return slot;
    }
    const slot: CanonicalFlagSlot = {
      id,
      team,
      color,
      sortKey,
      homeOrigin: [origin[0], origin[1], origin[2]],
      hasWorldHome: isWorldStand,
      lastOrigin: [origin[0], origin[1], origin[2]],
      lastState: 'home',
      lastCarrierId: null,
    };
    flagSlotById.set(id, canonicalFlags.length);
    canonicalFlags.push(slot);
    return slot;
  };

  const resolveCarriedFlagColor = (
    carrierTeam: TeamId,
    effects: number,
    model3Path: string | undefined,
    model4Path: string | undefined,
    onlyNeutralFlagsPresent: boolean,
  ): TeamColor | 'neutral' => {
    const m3 = parseExplicitFlagColorFromModelPath(model3Path);
    if (m3 && m3 !== 'generic') return m3;
    const m4 = parseExplicitFlagColorFromModelPath(model4Path);
    if (m4 && m4 !== 'generic') return m4;

    // Quake II / DP2 carrier effects: EF_FLAG1 -> Team 1's flag, EF_FLAG2 -> Team 2's flag
    if ((effects & DM2_EF.FLAG1) !== 0) {
      return teamColors[1];
    }
    if ((effects & DM2_EF.FLAG2) !== 0) {
      return teamColors[2];
    }

    if (onlyNeutralFlagsPresent) return 'neutral';

    // 2-team CTF default: carrier is carrying the opposing team's flag!
    if (activeTeamCount === 2) {
      const enemyTeam: TeamId = carrierTeam === 1 ? 2 : 1;
      return getTeamColor(teamColors, enemyTeam);
    }

    // 4-team fallback: pick first opposing active team color
    for (let t = 1; t <= 4; t++) {
      const tid = t as TeamId;
      if (tid !== carrierTeam && teamColors[tid]) {
        return teamColors[tid]!;
      }
    }
    return 'neutral';
  };

  // Fast O(N) pre-scan of segment frames to discover all world & carried flags and their home stands
  {
    const scanCs: Record<number, string> = { ...liveCs };
    const scanClientTeam = new Map<number, TeamId>();
    for (const [cIdx, st] of clients.entries()) {
      scanClientTeam.set(cIdx, st.team);
    }

    // Pass 1: discover world flag entities (gives true home origins + detects team vs center-only CTF)
    let sawTeamWorldFlag = false;
    let sawNeutralWorldFlag = false;
    for (let fi = 0; fi < segFrames.length; fi++) {
      const rawFrame = segFrames[fi];
      const ups = csUpdatesByFrame.get(rawFrame.frameIndex);
      if (ups) {
        for (let i = 0; i < ups.length; i++) {
          const u = ups[i];
          scanCs[u.index] = u.value;
          if (u.index >= DM2_CS.PLAYERSKINS && u.index < DM2_CS.PLAYERSKINS + 256) {
            const cIdx = u.index - DM2_CS.PLAYERSKINS;
            const hint = decodeDp2PlayerSkin(u.value).teamColorHint;
            const mapped = hint ? colorToTeamId.get(hint) : undefined;
            if (mapped) scanClientTeam.set(cIdx, mapped);
          }
        }
      }

      const ents = rawFrame.entities;
      for (let i = 0; i < ents.length; i++) {
        const ent = ents[i];
        if (ent.modelIndex === 255 || ent.modelIndex <= 1) continue;
        const flagColor = resolveWorldFlagColor(scanCs[DM2_CS.MODELS + ent.modelIndex], ent.skinNum);
        if (flagColor !== null) {
          registerCanonicalFlag(flagColor, ent.origin, true);
          if (flagColor === 'neutral') sawNeutralWorldFlag = true;
          else sawTeamWorldFlag = true;
        }
      }
    }

    const onlyNeutralWorld = sawNeutralWorldFlag && !sawTeamWorldFlag;

    // Pass 2: ensure any carried-only flag slots (e.g. short clips starting mid-carry) are registered too
    const scanCs2: Record<number, string> = { ...liveCs };
    for (let fi = 0; fi < segFrames.length; fi++) {
      const rawFrame = segFrames[fi];
      const ups = csUpdatesByFrame.get(rawFrame.frameIndex);
      if (ups) {
        for (let i = 0; i < ups.length; i++) {
          scanCs2[ups[i].index] = ups[i].value;
        }
      }

      const ents = rawFrame.entities;
      for (let i = 0; i < ents.length; i++) {
        const ent = ents[i];
        if (ent.modelIndex !== 255) continue;
        const m3Path = ent.modelIndex3 > 0 ? scanCs2[DM2_CS.MODELS + ent.modelIndex3] : undefined;
        const m4Path = ent.modelIndex4 > 0 ? scanCs2[DM2_CS.MODELS + ent.modelIndex4] : undefined;
        const hasFlagModel =
          parseExplicitFlagColorFromModelPath(m3Path) !== null ||
          parseExplicitFlagColorFromModelPath(m4Path) !== null;
        const hasFlagEffect = (ent.effects & (DM2_EF.FLAG1 | DM2_EF.FLAG2)) !== 0;
        if (!hasFlagModel && !hasFlagEffect) continue;

        const cIdx = ent.number >= 1 && ent.number <= 256 ? ent.number - 1 : ent.skinNum & 0xff;
        const carrierTeam = scanClientTeam.get(cIdx) ?? ((cIdx % 2 === 0 ? 1 : 2) as TeamId);
        const color = resolveCarriedFlagColor(
          carrierTeam,
          ent.effects,
          m3Path,
          m4Path,
          onlyNeutralWorld,
        );
        registerCanonicalFlag(color, ent.origin, false);
      }
    }

    // If a GRAB/CAP/hasFlag event occurs in a demo with no visible flag entities, register team flag slots
    if (canonicalFlags.length === 0) {
      let sawGrabOrHasFlag = false;
      for (let i = 0; i < segPrints.length; i++) {
        const pr = segPrints[i];
        if (pr.level === DM2_PRINT.EVENT) {
          const ev = formatDp2EventPrint(pr.text, finalCs);
          if (ev && (ev.eventId === DM2_GAME_EVENT.GRAB || ev.eventId === DM2_GAME_EVENT.CAP)) {
            sawGrabOrHasFlag = true;
            break;
          }
        } else if (pr.level === DM2_PRINT.SCOREDATA) {
          const entries = decodeDp2ScoreData(pr.text);
          if (entries.some((e) => e.hasFlag)) {
            sawGrabOrHasFlag = true;
            break;
          }
        }
      }
      if (sawGrabOrHasFlag) {
        for (let t = 1; t <= activeTeamCount; t++) {
          const tid = t as TeamId;
          const col = teamColors[tid];
          if (col) registerCanonicalFlag(col, [0, 0, 0], false);
        }
      }
    }
  }

  // Sort canonical flags deterministically: Team 1, Team 2, (Team 3, Team 4), Neutral
  canonicalFlags.sort((a, b) => a.sortKey - b.sortKey);
  flagSlotById.clear();
  const flagIdList: string[] = [];
  for (let i = 0; i < canonicalFlags.length; i++) {
    flagSlotById.set(canonicalFlags[i].id, i);
    flagIdList.push(canonicalFlags[i].id);
  }
  const onlyNeutralCanonicalFlags =
    canonicalFlags.length > 0 && canonicalFlags.every((f) => f.team === 0);

  // Track previous-frame airborne projectile slot positions to block recycled-slot streaks
  let prevProjByEntNum = new Map<number, PrevProjectileTrack>();
  // Track last-known world origin per entity number for out-of-PVS sounds & expiring grenades
  const lastEntityOrigins = new Map<number, Vec3>();
  // Track recent grenade detonations to collapse multi-frame DP2 grenade paint fountains
  const recentDetonates: Array<{ origin: Vec3; timeMs: number }> = [];
  const povEntNum = povClientIndex + 1;
  let prevScore1 = 0;
  let prevScore2 = 0;
  let prevScore3 = 0;
  let prevScore4 = 0;
  let anyFlagCarriedRecently = false;

  const pushMarkerDedup = (marker: DemoMarker, windowMs = MARKER_SOUND_DEDUP_MS): void => {
    for (let i = markers.length - 1; i >= 0; i--) {
      const existing = markers[i];
      if (marker.timeMs - existing.timeMs > windowMs) break;
      if (existing.kind === marker.kind) return;
    }
    markers.push(marker);
  };

  const hasRecentDetonateNear = (pos: Vec3, timeMs: number): boolean => {
    for (let i = recentDetonates.length - 1; i >= 0; i--) {
      const d = recentDetonates[i];
      if (timeMs - d.timeMs > GRENADE_DETONATE_DEDUP_MS) continue;
      if (
        Math.hypot(pos[0] - d.origin[0], pos[1] - d.origin[1], pos[2] - d.origin[2]) <
        GRENADE_DETONATE_DEDUP_DIST
      ) {
        return true;
      }
    }
    return false;
  };

  const recordDetonate = (pos: Vec3, timeMs: number): void => {
    recentDetonates.push({ origin: [pos[0], pos[1], pos[2]], timeMs });
    if (recentDetonates.length > 24) {
      recentDetonates.splice(0, recentDetonates.length - 24);
    }
  };

  // Track monotonic event IDs so main.ts deduplicates splats/shots/grenades cleanly at 180 Hz
  let nextSplatId = 1;
  let nextGrenEvId = 1;
  let nextShotId = 1;
  let nextSmokeId = 1;

  const activeSmokes: ActiveSmokeCloud[] = [];
  const markers: DemoMarker[] = [];
  const frames: DemoFrameRecord[] = [];
  const keyframes: DemoKeyframeEntry[] = [];

  const kfInterval =
    options.keyframeInterval !== undefined && Number.isFinite(options.keyframeInterval) && options.keyframeInterval >= 1
      ? Math.floor(options.keyframeInterval)
      : DEFAULT_DM2_KEYFRAME_INTERVAL;

  let roundNumber = 1;
  let frameStreamBytes = 0;
  let povEverHadWeaponOrNormal = false;

  // Quick pre-scan: did the POV recorder ever play (normal pmType / weapon / explicit team) vs pure observer?
  for (let i = 0; i < segFrames.length; i++) {
    const ps = segFrames[i].playerState;
    if (ps.gunIndex > 0 || (ps.pmType === DM2_PM_TYPE.NORMAL && (ps.velocity[0] !== 0 || ps.velocity[1] !== 0))) {
      povEverHadWeaponOrNormal = true;
      break;
    }
  }

  const baseServerTimeMs = segFrames.length > 0 ? segFrames[0].serverTimeMs : 0;
  const firstFrameTimeMs = segFrames.length > 0 ? segFrames[0].timeMs : 0;

  // Reusable scratch snapshot for zero-churn binary frame encoding
  const snap: WorldSnapshot = {
    tick: 0,
    serverTimeMs: baseServerTimeMs,
    roomId: `dm2-${mapName}`,
    mapName,
    mapTitle,
    mode,
    roundNumber: 1,
    roundState: 'active',
    roundTimerMs: 0,
    activeTeamCount,
    scores: activeTeamCount === 4 ? { 1: 0, 2: 0, 3: 0, 4: 0 } : { 1: 0, 2: 0 },
    teamColors,
    players: [],
    projectiles: [],
    flags: [],
    splats: [],
    grenadeEvents: [],
    smokeClouds: [],
    plats: [],
    shotEvents: [],
    matchOver: false,
    voteState: null,
    kills: [],
    announcements: [],
    rooms: [],
    settings: { ...DEFAULT_ROOM_SETTINGS },
  };

  for (let fi = 0; fi < segFrames.length; fi++) {
    const rawFrame = segFrames[fi];
    const gFrameIdx = rawFrame.frameIndex;
    const relTimeMs = Math.max(0, Math.round(rawFrame.timeMs - firstFrameTimeMs));
    const tick = Math.max(0, rawFrame.serverFrame >>> 0);

    // 1. Apply any mid-stream configstring updates arriving on this frame
    const csUpdates = csUpdatesByFrame.get(gFrameIdx);
    if (csUpdates) {
      for (let i = 0; i < csUpdates.length; i++) {
        const u = csUpdates[i];
        liveCs[u.index] = u.value;
        if (u.index >= DM2_CS.PLAYERSKINS && u.index < DM2_CS.PLAYERSKINS + 256) {
          applyPlayerSkinCs(u.index - DM2_CS.PLAYERSKINS, u.value);
        }
      }
    }

    // 2. Process prints arriving on this frame (SCOREDATA, EVENT, CHATN, plain prints)
    let sawEventMarkerThisFrame = false;
    const framePrints = printsByFrame.get(gFrameIdx);
    if (framePrints) {
      for (let i = 0; i < framePrints.length; i++) {
        const pr = framePrints[i];
        if (pr.level === DM2_PRINT.SCOREDATA) {
          const scoreEntries = decodeDp2ScoreData(pr.text);
          for (let j = 0; j < scoreEntries.length; j++) {
            const se = scoreEntries[j];
            const cl = ensureClient(se.clientIndex);
            cl.alive = se.alive;
            cl.hasFlag = se.hasFlag;
            if (!se.hasFlag) cl.carryingFlagId = null;
            cl.pingMs = se.ping;
            cl.kills = se.kills;
            cl.deaths = se.deaths;
            cl.captures = se.caps;
            if (se.team >= 1 && se.team <= 4) {
              cl.team = clampTeamId(se.team, activeTeamCount);
              cl.hasExplicitTeam = true;
              cl.isObserver = false;
            } else if (se.team === 0) {
              cl.isObserver = true;
            }
          }
        } else if (pr.level === DM2_PRINT.EVENT) {
          const ev = formatDp2EventPrint(pr.text, liveCs);
          if (!ev) continue;
          const actor = ev.actorClientIndex !== undefined ? ensureClient(ev.actorClientIndex) : null;
          const target = ev.targetClientIndex !== undefined ? ensureClient(ev.targetClientIndex) : null;

          if (ev.eventId === DM2_GAME_EVENT.JOIN && actor) {
            if (ev.teamIndex !== undefined && ev.teamIndex >= 1 && ev.teamIndex <= 4) {
              actor.team = clampTeamId(ev.teamIndex, activeTeamCount);
              actor.hasExplicitTeam = true;
              actor.isObserver = false;
            } else if (ev.teamIndex === 0) {
              actor.isObserver = true;
            }
          } else if (
            ev.eventId === DM2_GAME_EVENT.KILL ||
            ev.eventId === DM2_GAME_EVENT.SUICIDE ||
            ev.eventId === DM2_GAME_EVENT.FFIRE
          ) {
            if (actor) actor.kills++;
            if (target) {
              target.deaths++;
              target.alive = false;
              target.hasFlag = false;
              target.carryingFlagId = null;
            }
            const label = ev.text.trim() || `${actor?.name ?? 'Player'} eliminated ${target?.name ?? 'opponent'}`;
            markers.push({
              timeMs: relTimeMs,
              tick,
              frameIndex: fi,
              kind: 'elim',
              label,
              team: actor?.team,
              actorId: actor?.id,
            });
            sawEventMarkerThisFrame = true;
          } else if (ev.eventId === DM2_GAME_EVENT.GRAB) {
            if (actor) actor.hasFlag = true;
            markers.push({
              timeMs: relTimeMs,
              tick,
              frameIndex: fi,
              kind: 'grab',
              label: ev.text.trim() || `${actor?.name ?? 'Player'} grabbed the flag`,
              team: actor?.team,
              actorId: actor?.id,
            });
            sawEventMarkerThisFrame = true;
          } else if (ev.eventId === DM2_GAME_EVENT.CAP) {
            if (actor) {
              actor.captures++;
              actor.hasFlag = false;
              actor.carryingFlagId = null;
            }
            markers.push({
              timeMs: relTimeMs,
              tick,
              frameIndex: fi,
              kind: 'capture',
              label: ev.text.trim() || `${actor?.name ?? 'Player'} captured the flag`,
              team: actor?.team,
              actorId: actor?.id,
            });
            sawEventMarkerThisFrame = true;
          } else if (ev.eventId === DM2_GAME_EVENT.DROPFLAG) {
            if (actor) {
              actor.hasFlag = false;
              actor.carryingFlagId = null;
            }
          } else if (ev.eventId === DM2_GAME_EVENT.ROUNDSTART) {
            roundNumber++;
            for (const c of clients.values()) {
              c.hasFlag = false;
              c.carryingFlagId = null;
            }
            for (let fiSlot = 0; fiSlot < canonicalFlags.length; fiSlot++) {
              const cf = canonicalFlags[fiSlot];
              cf.lastState = 'home';
              cf.lastCarrierId = null;
              cf.lastOrigin = [cf.homeOrigin[0], cf.homeOrigin[1], cf.homeOrigin[2]];
            }
            markers.push({
              timeMs: relTimeMs,
              tick,
              frameIndex: fi,
              kind: 'round',
              label: ev.text.trim() || `Round ${roundNumber}`,
            });
            sawEventMarkerThisFrame = true;
          } else if (ev.eventId === DM2_GAME_EVENT.ROUNDOVER) {
            for (const c of clients.values()) {
              c.hasFlag = false;
              c.carryingFlagId = null;
            }
            for (let fiSlot = 0; fiSlot < canonicalFlags.length; fiSlot++) {
              const cf = canonicalFlags[fiSlot];
              cf.lastState = 'home';
              cf.lastCarrierId = null;
              cf.lastOrigin = [cf.homeOrigin[0], cf.homeOrigin[1], cf.homeOrigin[2]];
            }
          }
        } else if (pr.level >= DM2_PRINT.CHATN && pr.level <= DM2_PRINT.CHATN_RESERVED2) {
          // Ensure chat sender exists in roster tracking
          const chat = decodeDp2ChatPrint(pr.level, pr.text, liveCs);
          if (chat) {
            const cl = ensureClient(chat.clientIndex);
            if (chat.senderName) cl.name = chat.senderName;
          }
        } else if (!sawEventMarkerThisFrame && pr.level <= DM2_PRINT.CHAT) {
          // Legacy plain-text DP2 kill/grab/cap/round fallback
          const clean = stripDp2FormatCodes(pr.text).trim();
          if (clean.length > 0) {
            const lower = clean.toLowerCase();
            if (lower.includes('eliminat') || lower.includes('tagged') || lower.includes('splatted')) {
              markers.push({ timeMs: relTimeMs, tick, frameIndex: fi, kind: 'elim', label: clean });
            } else if (lower.includes('captur') && lower.includes('flag')) {
              markers.push({ timeMs: relTimeMs, tick, frameIndex: fi, kind: 'capture', label: clean });
            } else if ((lower.includes('grab') || lower.includes('took')) && lower.includes('flag')) {
              markers.push({ timeMs: relTimeMs, tick, frameIndex: fi, kind: 'grab', label: clean });
            } else if (lower.includes('round started') || lower.includes('new round')) {
              roundNumber++;
              markers.push({ timeMs: relTimeMs, tick, frameIndex: fi, kind: 'round', label: clean });
            }
          }
        }
      }
    }

    // 3. Build active players, projectiles, and deterministic canonical flags for this frame
    const framePlayers: PlayerSnapshot[] = [];
    const framePlayerByEntNum = new Map<number, PlayerSnapshot>();
    const frameProjectiles: ProjectileSnapshot[] = [];
    const nextProjByEntNum = new Map<number, PrevProjectileTrack>();
    const worldFlagsSeenBySlot = new Map<number, Vec3>();
    const carriedFlagsBySlot = new Map<number, { origin: Vec3; carrierId: string }>();
    const seenClientIndices = new Set<number>();

    const ps = rawFrame.playerState;
    const stats = ps.stats;
    const score1 = Math.max(0, stats[DM2_STAT.SCORE_TEAM1] || 0);
    const score2 = Math.max(0, stats[DM2_STAT.SCORE_TEAM2] || 0);
    const score3 = Math.max(0, stats[DM2_STAT.SCORE_TEAM3] || 0);
    const score4 = Math.max(0, stats[DM2_STAT.SCORE_TEAM4] || 0);

    // 3a. Parse active entities (other players, airborne balls/grenades, world flags)
    const ents = rawFrame.entities;
    for (let i = 0; i < ents.length; i++) {
      const ent = ents[i];
      lastEntityOrigins.set(ent.number, [ent.origin[0], ent.origin[1], ent.origin[2]]);

      // Player entity (`modelIndex === 255` in Quake II Protocol 34!)
      if (ent.modelIndex === 255) {
        const clientIdx = ent.number >= 1 && ent.number <= 256 ? ent.number - 1 : ent.skinNum & 0xff;
        // Skip duplicate POV entity if we will emit POV directly from `playerState`
        if (clientIdx === povClientIndex && povEverHadWeaponOrNormal) continue;
        if (seenClientIndices.has(clientIdx)) continue;
        seenClientIndices.add(clientIdx);

        const cl = ensureClient(clientIdx);
        cl.everActive = true;

        // Infer held marker from `modelIndex2` (w_*.md2 / g_*.md2)
        if (ent.modelIndex2 > 0) {
          const inferred = inferMarkerFromModelPath(liveCs[DM2_CS.MODELS + ent.modelIndex2]);
          if (inferred) cl.marker = inferred;
        }

        // Detect carried flag via `modelIndex3`/`modelIndex4`, `EF_FLAG1/2`, or `scoreData.hasFlag`
        const m3Path = ent.modelIndex3 > 0 ? liveCs[DM2_CS.MODELS + ent.modelIndex3] : undefined;
        const m4Path = ent.modelIndex4 > 0 ? liveCs[DM2_CS.MODELS + ent.modelIndex4] : undefined;
        const hasCarryFlagModel =
          parseExplicitFlagColorFromModelPath(m3Path) !== null ||
          parseExplicitFlagColorFromModelPath(m4Path) !== null;
        const hasCarryFlagEffect = (ent.effects & (DM2_EF.FLAG1 | DM2_EF.FLAG2)) !== 0;
        const carryingFlag = hasCarryFlagModel || hasCarryFlagEffect || cl.hasFlag;

        let carryingFlagId: string | null = null;
        if (carryingFlag) {
          const carriedColor = resolveCarriedFlagColor(
            cl.team,
            ent.effects,
            m3Path,
            m4Path,
            onlyNeutralCanonicalFlags,
          );
          const { id: canonicalId } = canonicalIdForFlag(carriedColor);
          const slotIdx = flagSlotById.get(canonicalId);
          if (slotIdx !== undefined) {
            carryingFlagId = canonicalFlags[slotIdx].id;
            cl.carryingFlagId = carryingFlagId;
            carriedFlagsBySlot.set(slotIdx, {
              origin: [ent.origin[0], ent.origin[1], ent.origin[2]],
              carrierId: cl.id,
            });
          } else {
            carryingFlagId = canonicalId;
            cl.carryingFlagId = canonicalId;
          }
        } else {
          cl.carryingFlagId = null;
        }

        // Derive smooth finite-difference velocity for 3P athlete leg/strafe animation!
        const ox = ent.origin[0];
        const oy = ent.origin[1];
        const oz = ent.origin[2];
        if (cl.lastOrigin && relTimeMs > cl.lastSeenTimeMs) {
          const dtSec = (relTimeMs - cl.lastSeenTimeMs) / 1000;
          const dx = ox - cl.lastOrigin[0];
          const dy = oy - cl.lastOrigin[1];
          const dz = oz - cl.lastOrigin[2];
          if (dtSec > 0 && dtSec <= 0.5 && Math.hypot(dx, dy, dz) < TELEPORT_VELOCITY_SNAP_DIST) {
            cl.velocity[0] = dx / dtSec;
            cl.velocity[1] = dy / dtSec;
            cl.velocity[2] = dz / dtSec;
          } else {
            cl.velocity[0] = 0;
            cl.velocity[1] = 0;
            cl.velocity[2] = 0;
          }
        }
        cl.lastOrigin = [ox, oy, oz];
        cl.lastSeenTimeMs = relTimeMs;

        const alive = !isEntityDeadPose(ent);
        const ducked = alive && isEntityCrouching(ent);
        const speed2d = Math.hypot(cl.velocity[0], cl.velocity[1]);
        const onGround = Math.abs(cl.velocity[2]) < 45;
        const yaw = ent.angles[1] * DEG2RAD;
        // Quake II entity pitch is sent as pitch/3 and negative = up; DP3 positive pitch = up!
        const pitch = Math.max(-1.45, Math.min(1.45, -(ent.angles[0] * 3) * DEG2RAD));

        const pSnap: PlayerSnapshot = {
          id: cl.id,
          name: cl.name,
          isBot: false,
          team: cl.team,
          alive,
          origin: [ox, oy, oz],
          velocity: [cl.velocity[0], cl.velocity[1], cl.velocity[2]],
          yaw,
          pitch,
          ducked,
          onGround,
          jumpHeld: !onGround,
          rampSliding: false,
          crouchSliding: ducked && onGround && speed2d > 190,
          marker: cl.marker,
          barrel: cl.barrel,
          ammo: 100,
          hopperMax: 200,
          co2Percent: 100,
          grenades: 0,
          smokeGrenades: 0,
          spectateMode: 'none',
          spectateTargetId: null,
          kills: cl.kills,
          deaths: cl.deaths,
          captures: cl.captures,
          pingMs: cl.pingMs,
          lastAckSeq: tick,
          carryingFlagId,
          respawnMs: 0,
        };
        framePlayers.push(pSnap);
        framePlayerByEntNum.set(ent.number, pSnap);
        continue;
      }

      if (ent.modelIndex <= 1) continue;
      const modelPath = liveCs[DM2_CS.MODELS + ent.modelIndex];
      if (!modelPath) continue;
      const lowerModel = modelPath.toLowerCase();

      // Airborne paintballs & grenades (`models/paint/ball.md2`, `models/items/grenades/*/air.md2`)
      let projKind: ProjectileKind | null = null;
      if (lowerModel.includes('paint/ball') || lowerModel.endsWith('/ball.md2') || lowerModel.endsWith('/ball.md3')) {
        projKind = 'ball';
      } else if (lowerModel.includes('grenades/paint/air')) {
        projKind = 'grenade';
      } else if (lowerModel.includes('grenades/smoke/air')) {
        projKind = 'smoke';
      }

      if (projKind !== null) {
        const dtSec = DM2_FRAME_INTERVAL_MS / 1000;
        const ox = ent.origin[0];
        const oy = ent.origin[1];
        const oz = ent.origin[2];
        const oldDx = ox - ent.oldOrigin[0];
        const oldDy = oy - ent.oldOrigin[1];
        const oldDz = oz - ent.oldOrigin[2];
        const oldDist = Math.hypot(oldDx, oldDy, oldDz);

        const prevTrack = prevProjByEntNum.get(ent.number);
        const hasPrevSameKind =
          prevTrack !== undefined &&
          prevTrack.kind === projKind &&
          relTimeMs > prevTrack.timeMs &&
          relTimeMs - prevTrack.timeMs <= 250;
        const prevStepDist = hasPrevSameKind
          ? Math.hypot(
              ox - prevTrack.origin[0],
              oy - prevTrack.origin[1],
              oz - prevTrack.origin[2],
            )
          : 0;

        let rawVx = 0;
        let rawVy = 0;
        let rawVz = 0;
        if (oldDist > 0.001) {
          // Guard against recycled Quake II edict slots or teleports (> 420u step or > 4200 u/s)
          if (
            oldDist <= DM2_MAX_PROJECTILE_STEP_DIST &&
            oldDist / dtSec <= DM2_MAX_PROJECTILE_SPEED_UPS &&
            (!hasPrevSameKind || prevStepDist <= DM2_MAX_PROJECTILE_STEP_DIST)
          ) {
            rawVx = oldDx / dtSec;
            rawVy = oldDy / dtSec;
            rawVz = oldDz / dtSec;
          }
        } else if (hasPrevSameKind && prevStepDist <= DM2_MAX_PROJECTILE_STEP_DIST) {
          const stepDtSec = (relTimeMs - prevTrack.timeMs) / 1000;
          if (stepDtSec > 0 && prevStepDist / stepDtSec <= DM2_MAX_PROJECTILE_SPEED_UPS) {
            rawVx = (ox - prevTrack.origin[0]) / stepDtSec;
            rawVy = (oy - prevTrack.origin[1]) / stepDtSec;
            rawVz = (oz - prevTrack.origin[2]) / stepDtSec;
          }
        }

        const clampedVel = clampProjectileVelocity(rawVx, rawVy, rawVz);
        nextProjByEntNum.set(ent.number, {
          origin: [ox, oy, oz],
          timeMs: relTimeMs,
          kind: projKind,
        });

        const color: TeamColor =
          projKind === 'ball' ? colorFromPaintballSkin(ent.skinNum) : getTeamColor(teamColors, 1);
        const team: TeamId = colorToTeamId.get(color) ?? 1;
        frameProjectiles.push({
          id: ent.number >>> 0,
          ownerId: '',
          team,
          color,
          origin: [ox, oy, oz],
          velocity: clampedVel,
          kind: projKind,
          fuseMs: projKind === 'ball' ? undefined : 1500,
        });
        continue;
      }

      // World flag entities (`players/male/flag*.md2`, `models/items/flag/tris.md2` + `ent.skinNum`)
      const flagColor = resolveWorldFlagColor(lowerModel, ent.skinNum);
      if (flagColor !== null) {
        const { id: canonicalId } = canonicalIdForFlag(flagColor);
        const slotIdx = flagSlotById.get(canonicalId);
        if (slotIdx !== undefined) {
          worldFlagsSeenBySlot.set(slotIdx, [ent.origin[0], ent.origin[1], ent.origin[2]]);
        }
      }
    }

    prevProjByEntNum = nextProjByEntNum;

    // 3b. Emit recorded POV camera/player from `playerState` (handles BOTH active 1P play AND PM_FREEZE chasecam!)
    const povClient = ensureClient(povClientIndex);
    if (ps.gunIndex > 0) {
      const povMarker = inferMarkerFromModelPath(liveCs[DM2_CS.MODELS + ps.gunIndex]);
      if (povMarker) povClient.marker = povMarker;
    }
    const povHasValidPose =
      ps.origin[0] !== 0 ||
      ps.origin[1] !== 0 ||
      ps.origin[2] !== 0 ||
      ps.viewAngles[0] !== 0 ||
      ps.viewAngles[1] !== 0;
    const shouldIncludePov =
      povEverHadWeaponOrNormal ||
      povHasValidPose ||
      !povClient.isObserver ||
      framePlayers.length === 0;

    let povSnapThisFrame: PlayerSnapshot | null = null;
    if (shouldIncludePov && !seenClientIndices.has(povClientIndex)) {
      seenClientIndices.add(povClientIndex);
      povClient.everActive = true;

      const isChaseObserver =
        ps.pmType === DM2_PM_TYPE.FREEZE && ps.gunIndex === 0 && povClient.isObserver;
      const povAlive =
        ps.pmType !== DM2_PM_TYPE.DEAD && ps.pmType !== DM2_PM_TYPE.GIB;
      // Only treat `viewOffset[2] <= 8` as ducked during active play; PM_FREEZE chasecam always sends viewOffset[2] = 0!
      const povDucked =
        (ps.pmFlags & DM2_PMF.DUCKED) !== 0 ||
        (ps.pmType === DM2_PM_TYPE.NORMAL && ps.viewOffset[2] <= 8);
      const povOnGround = (ps.pmFlags & DM2_PMF.ON_GROUND) !== 0;
      const povJumpHeld = (ps.pmFlags & DM2_PMF.JUMP_HELD) !== 0;

      // Exact eye-height alignment with `main.ts` (`eyeZ = origin.z + (ducked ? DUCK_EYE_Z : STAND_EYE_Z)`):
      // Quake II renders exact camera eye at `ps.origin[2] + ps.viewOffset[2]`.
      // Adjusting origin.z by `ps.viewOffset[2] - expectedEyeOffset` matches:
      //  - normal standing (`viewOffset=22` -> delta 0),
      //  - normal crouching (`viewOffset=-2` -> delta 0),
      //  - smooth crouch/stair bob (`viewOffset=14.5` -> exact sub-unit eye height!),
      //  - `PM_FREEZE` chasecam (`viewOffset=0` -> `ps.origin[2] - 22` so camera renders at exact `ps.origin[2]`!).
      const expectedEyeOffset = povDucked ? DUCK_EYE_Z : STAND_EYE_Z;
      const adjustedPovZ = ps.origin[2] + ps.viewOffset[2] - expectedEyeOffset;

      let povVx = ps.velocity[0];
      let povVy = ps.velocity[1];
      let povVz = ps.velocity[2];
      if (isChaseObserver && povVx === 0 && povVy === 0 && povVz === 0) {
        if (povClient.lastOrigin && relTimeMs > povClient.lastSeenTimeMs) {
          const dtSec = (relTimeMs - povClient.lastSeenTimeMs) / 1000;
          const dx = ps.origin[0] - povClient.lastOrigin[0];
          const dy = ps.origin[1] - povClient.lastOrigin[1];
          const dz = adjustedPovZ - povClient.lastOrigin[2];
          if (dtSec > 0 && dtSec <= 0.5 && Math.hypot(dx, dy, dz) < TELEPORT_VELOCITY_SNAP_DIST) {
            povVx = dx / dtSec;
            povVy = dy / dtSec;
            povVz = dz / dtSec;
          }
        }
      }
      povClient.lastOrigin = [ps.origin[0], ps.origin[1], adjustedPovZ];
      povClient.lastSeenTimeMs = relTimeMs;

      const povSpeed2d = Math.hypot(povVx, povVy);
      // Quake II `ps.viewAngles` is already final world angles `[pitchDeg (negative=UP), yawDeg, rollDeg]` (do NOT add deltaAngles!).
      const povYaw = ps.viewAngles[1] * DEG2RAD;
      const povPitch = Math.max(-1.55, Math.min(1.55, -ps.viewAngles[0] * DEG2RAD));
      const povAmmo = Math.max(0, stats[DM2_STAT.PB_PAINTCOUNT] || 0);
      const povCo2 = Math.max(0, Math.min(100, stats[DM2_STAT.CO2BAR] || 100));
      const povGrenades = Math.max(0, Math.min(3, stats[DM2_STAT.PB_GRENADE] || 0));

      // Emit carried flag for active POV carrier (e.g. from DM2_GAME_EVENT.GRAB / SCOREDATA)
      let povCarryingFlagId: string | null = null;
      if (povClient.hasFlag && povAlive && !isChaseObserver) {
        const povCarryColor = resolveCarriedFlagColor(
          povClient.team,
          0,
          undefined,
          undefined,
          onlyNeutralCanonicalFlags,
        );
        const { id: canonicalId } = canonicalIdForFlag(povCarryColor);
        const slotIdx = flagSlotById.get(canonicalId);
        if (slotIdx !== undefined && !carriedFlagsBySlot.has(slotIdx)) {
          povCarryingFlagId = canonicalFlags[slotIdx].id;
          povClient.carryingFlagId = povCarryingFlagId;
          carriedFlagsBySlot.set(slotIdx, {
            origin: [ps.origin[0], ps.origin[1], adjustedPovZ],
            carrierId: povClient.id,
          });
        } else {
          povCarryingFlagId = povClient.carryingFlagId ?? canonicalId;
        }
      } else {
        povClient.carryingFlagId = null;
      }

      const povSnap: PlayerSnapshot = {
        id: povClient.id,
        name: povClient.name,
        isBot: false,
        team: povClient.team,
        alive: povAlive,
        isSpectator: isChaseObserver || ps.pmType === DM2_PM_TYPE.SPECTATOR,
        origin: [ps.origin[0], ps.origin[1], adjustedPovZ],
        velocity: [povVx, povVy, povVz],
        yaw: povYaw,
        pitch: povPitch,
        ducked: povDucked,
        onGround: povOnGround,
        jumpHeld: povJumpHeld,
        rampSliding: false,
        crouchSliding: povDucked && povOnGround && povSpeed2d > 190,
        marker: povClient.marker,
        barrel: povClient.barrel,
        ammo: povAmmo,
        hopperMax: 200,
        co2Percent: povCo2,
        grenades: povGrenades,
        smokeGrenades: 0,
        spectateMode:
          ps.pmType === DM2_PM_TYPE.SPECTATOR
            ? 'free'
            : isChaseObserver
              ? 'chase'
              : 'none',
        spectateTargetId: null,
        kills: povClient.kills,
        deaths: povClient.deaths,
        captures: povClient.captures,
        pingMs: povClient.pingMs,
        lastAckSeq: tick,
        carryingFlagId: povCarryingFlagId,
        respawnMs: 0,
      };
      framePlayers.unshift(povSnap);
      framePlayerByEntNum.set(povClientIndex + 1, povSnap);
      povSnapThisFrame = povSnap;
      lastEntityOrigins.set(povEntNum, [povSnap.origin[0], povSnap.origin[1], povSnap.origin[2]]);
    }

    // 3c. Assemble fixed-slot `frameFlags` aligned 1:1 with `header.flagIds` for binaryCodec fidelity!
    const frameFlags: FlagSnapshot[] = new Array<FlagSnapshot>(canonicalFlags.length);
    for (let slotIdx = 0; slotIdx < canonicalFlags.length; slotIdx++) {
      const slot = canonicalFlags[slotIdx];
      const carried = carriedFlagsBySlot.get(slotIdx);
      const worldOrigin = worldFlagsSeenBySlot.get(slotIdx);

      if (carried) {
        slot.lastState = 'carried';
        slot.lastCarrierId = carried.carrierId;
        slot.lastOrigin = [carried.origin[0], carried.origin[1], carried.origin[2]];
      } else if (worldOrigin) {
        const distHome = Math.hypot(
          worldOrigin[0] - slot.homeOrigin[0],
          worldOrigin[1] - slot.homeOrigin[1],
          worldOrigin[2] - slot.homeOrigin[2],
        );
        slot.lastState = slot.hasWorldHome && distHome > FLAG_DROPPED_HOME_DIST ? 'dropped' : 'home';
        slot.lastCarrierId = null;
        slot.lastOrigin = [worldOrigin[0], worldOrigin[1], worldOrigin[2]];
      } else if (slot.lastState === 'carried') {
        // If previous carrier is visible without flag, dead, or lost hasFlag, cleanly return flag to base
        let keepCarried = false;
        if (slot.lastCarrierId) {
          for (const cl of clients.values()) {
            if (cl.id !== slot.lastCarrierId) continue;
            const visibleThisFrame = seenClientIndices.has(cl.clientIndex);
            if (!visibleThisFrame && cl.alive && cl.hasFlag) {
              keepCarried = true;
            }
            break;
          }
        }
        if (!keepCarried) {
          slot.lastState = 'home';
          slot.lastCarrierId = null;
          slot.lastOrigin = [slot.homeOrigin[0], slot.homeOrigin[1], slot.homeOrigin[2]];
        }
      }

      frameFlags[slotIdx] = {
        id: slot.id,
        team: slot.team,
        origin: [slot.lastOrigin[0], slot.lastOrigin[1], slot.lastOrigin[2]],
        state: slot.lastState,
        carrierId: slot.lastCarrierId,
      };
    }

    // Prune expired grenade detonation dedup entries
    while (recentDetonates.length > 0 && relTimeMs - recentDetonates[0].timeMs > GRENADE_DETONATE_DEDUP_MS) {
      recentDetonates.shift();
    }

    // Score-bump capture fallback for CTF when a flag was carried recently & no capture marker fired
    let anyFlagCarriedThisFrame = false;
    for (let slotIdx = 0; slotIdx < frameFlags.length; slotIdx++) {
      if (frameFlags[slotIdx].state === 'carried') {
        anyFlagCarriedThisFrame = true;
        break;
      }
    }
    if (fi > 0 && mode === 'ctf' && (anyFlagCarriedRecently || anyFlagCarriedThisFrame)) {
      let scoringTeam: TeamId | undefined;
      if (score1 > prevScore1) scoringTeam = 1;
      else if (score2 > prevScore2) scoringTeam = 2;
      else if (activeTeamCount === 4 && score3 > prevScore3) scoringTeam = 3;
      else if (activeTeamCount === 4 && score4 > prevScore4) scoringTeam = 4;
      if (scoringTeam !== undefined) {
        pushMarkerDedup({
          timeMs: relTimeMs,
          tick,
          frameIndex: fi,
          kind: 'capture',
          label: 'Flag Captured',
          team: scoringTeam,
        });
      }
    }
    prevScore1 = score1;
    prevScore2 = score2;
    prevScore3 = score3;
    prevScore4 = score4;
    anyFlagCarriedRecently = anyFlagCarriedThisFrame;

    // 4. Convert frame `tempEntities` into DP3 `splats`, `grenadeEvents`, and `smokeClouds`
    const frameSplats: SplatEvent[] = [];
    const frameGrenEvents: GrenadeEvent[] = [];
    const frameTEs = teByFrame.get(gFrameIdx);

    if (frameTEs) {
      for (let i = 0; i < frameTEs.length; i++) {
        const te = frameTEs[i];
        if (te.type === DM2_TE.LASER_SPARKS) {
          const color: TeamColor = te.paintColor ?? decodeDp2PaintColor(te.color ?? 0);
          const count = te.count ?? 16;
          // DP2 paintball splats emit count=8 (player/small) or count=15/16 (wall);
          // paint grenade bursts emit count >= 30 (typically 100 sparks/ray).
          const isGrenadeBurst = count >= 30;
          const normal: Vec3 = te.dir ? [te.dir[0], te.dir[1], te.dir[2]] : [0, 0, 1];
          if (frameSplats.length < MAX_SPLATS_PER_FRAME) {
            frameSplats.push({
              id: nextSplatId++,
              origin: [te.pos[0], te.pos[1], te.pos[2]],
              normal,
              color,
              radius: isGrenadeBurst ? 11 : 6,
              grenadeBurst: isGrenadeBurst || undefined,
            });
          }
          if (
            isGrenadeBurst &&
            frameGrenEvents.length < MAX_GRENADE_EVENTS_PER_FRAME &&
            !hasRecentDetonateNear(te.pos, relTimeMs)
          ) {
            recordDetonate(te.pos, relTimeMs);
            frameGrenEvents.push({
              id: nextGrenEvId++,
              kind: 'detonate',
              origin: [te.pos[0], te.pos[1], te.pos[2]],
              color,
            });
          }
        } else if (te.type === DM2_TE.CHAINFIST_SMOKE) {
          // Cluster nearby DP2 smoke puffs into smooth volumetric DP3 smoke clouds
          let clustered = false;
          for (let s = 0; s < activeSmokes.length; s++) {
            const sc = activeSmokes[s];
            const dx = sc.origin[0] - te.pos[0];
            const dy = sc.origin[1] - te.pos[1];
            const dz = sc.origin[2] - te.pos[2];
            if (dx * dx + dy * dy + dz * dz < SMOKE_CLUSTER_DIST_SQ) {
              sc.expireTimeMs = Math.max(sc.expireTimeMs, relTimeMs + SMOKE_CLOUD_TTL_MS);
              clustered = true;
              break;
            }
          }
          if (!clustered) {
            if (activeSmokes.length >= MAX_SMOKE_CLOUDS) {
              activeSmokes.shift();
            }
            const smokeColor = getTeamColor(teamColors, 1);
            activeSmokes.push({
              id: nextSmokeId++,
              origin: [te.pos[0], te.pos[1], te.pos[2]],
              team: 1,
              color: smokeColor,
              spawnTimeMs: relTimeMs,
              expireTimeMs: relTimeMs + SMOKE_CLOUD_TTL_MS,
            });
            if (frameGrenEvents.length < MAX_GRENADE_EVENTS_PER_FRAME) {
              frameGrenEvents.push({
                id: nextGrenEvId++,
                kind: 'smoke_deploy',
                origin: [te.pos[0], te.pos[1], te.pos[2]],
                color: smokeColor,
              });
            }
          }
        } else if (
          te.type === DM2_TE.GRENADE_EXPLOSION ||
          te.type === DM2_TE.EXPLOSION1 ||
          te.type === DM2_TE.EXPLOSION2 ||
          te.type === DM2_TE.PLAIN_EXPLOSION
        ) {
          if (
            frameGrenEvents.length < MAX_GRENADE_EVENTS_PER_FRAME &&
            !hasRecentDetonateNear(te.pos, relTimeMs)
          ) {
            recordDetonate(te.pos, relTimeMs);
            frameGrenEvents.push({
              id: nextGrenEvId++,
              kind: 'detonate',
              origin: [te.pos[0], te.pos[1], te.pos[2]],
              color: getTeamColor(teamColors, 1),
            });
          }
        }
      }
    }

    // Expire & project active smoke clouds for this frame
    const frameSmokes: SmokeCloudSnapshot[] = [];
    for (let s = activeSmokes.length - 1; s >= 0; s--) {
      const sc = activeSmokes[s];
      const remMs = sc.expireTimeMs - relTimeMs;
      if (remMs <= 0) {
        activeSmokes.splice(s, 1);
        continue;
      }
      const ageMs = Math.max(0, relTimeMs - sc.spawnTimeMs);
      const grow01 = Math.min(1, ageMs / 1200);
      const radius = 32 + (SMOKE_CLOUD_MAX_RADIUS - 32) * grow01;
      frameSmokes.push({
        id: sc.id,
        origin: [sc.origin[0], sc.origin[1], sc.origin[2]],
        radius,
        maxRadius: SMOKE_CLOUD_MAX_RADIUS,
        remainingMs: remMs,
        totalMs: SMOKE_CLOUD_TTL_MS,
        team: sc.team,
        color: sc.color,
      });
    }

    // 5. Convert `muzzleFlashes` and DP2 `sounds` into DP3 `shotEvents`, hit/world `splats`, `grenadeEvents`, & markers
    const frameShots: ShotEvent[] = [];
    const shotEntitiesThisFrame = new Set<number>();
    const hitSplatPlayersThisFrame = new Set<string>();
    for (let i = 0; i < frameSplats.length; i++) {
      if (frameSplats[i].hitPlayerId) hitSplatPlayersThisFrame.add(frameSplats[i].hitPlayerId!);
    }

    const frameFlashes = flashesByFrame.get(gFrameIdx);
    if (frameFlashes) {
      for (let i = 0; i < frameFlashes.length; i++) {
        if (frameShots.length >= MAX_SHOTS_PER_FRAME) break;
        const mf = frameFlashes[i];
        const shooter =
          framePlayerByEntNum.get(mf.entity) ??
          (mf.entity === povEntNum ? povSnapThisFrame ?? undefined : undefined);
        if (!shooter) continue;
        shotEntitiesThisFrame.add(mf.entity);
        const cp = Math.cos(shooter.pitch);
        const dir: Vec3 = [cp * Math.cos(shooter.yaw), cp * Math.sin(shooter.yaw), Math.sin(shooter.pitch)];
        frameShots.push({
          id: nextShotId++,
          shooterId: shooter.id,
          marker: shooter.marker,
          origin: [shooter.origin[0], shooter.origin[1], shooter.origin[2] + (shooter.ducked ? 4 : 22)],
          dir,
        });
      }
    }

    const frameSounds = soundsByFrame.get(gFrameIdx);
    if (frameSounds) {
      for (let i = 0; i < frameSounds.length; i++) {
        const snd = frameSounds[i];
        const sndPath = liveCs[DM2_CS.SOUNDS + snd.soundNum];
        if (!sndPath) continue;
        const lowerSnd = sndPath.toLowerCase();

        // 5a. DP2 marker gunfire (`guns/acock*.wav`, `guns/mag*.wav`, `guns/68carb*.wav`, `guns/pgp*.wav`, etc.)
        if (
          lowerSnd.includes('guns/') &&
          !lowerSnd.includes('click') &&
          !lowerSnd.includes('oldgren') &&
          !lowerSnd.includes('empty')
        ) {
          if (frameShots.length >= MAX_SHOTS_PER_FRAME) continue;
          if (snd.entity > 0 && shotEntitiesThisFrame.has(snd.entity)) continue;
          const inferredMarker = inferMarkerFromModelPath(lowerSnd);
          const shooter =
            (snd.entity > 0 ? framePlayerByEntNum.get(snd.entity) : undefined) ??
            (snd.entity === povEntNum ? povSnapThisFrame ?? undefined : undefined);

          if (shooter) {
            if (snd.entity > 0) shotEntitiesThisFrame.add(snd.entity);
            const marker = inferredMarker ?? shooter.marker;
            const cp = Math.cos(shooter.pitch);
            const dir: Vec3 = [cp * Math.cos(shooter.yaw), cp * Math.sin(shooter.yaw), Math.sin(shooter.pitch)];
            frameShots.push({
              id: nextShotId++,
              shooterId: shooter.id,
              marker,
              origin: [shooter.origin[0], shooter.origin[1], shooter.origin[2] + (shooter.ducked ? 4 : 22)],
              dir,
            });
          } else if (snd.entity >= 1 && snd.entity <= 256) {
            // Out-of-PVS client gunshot fallback using tracked last-known player origin
            const cl = clients.get(snd.entity - 1);
            const fallbackOrigin = snd.pos ?? cl?.lastOrigin ?? lastEntityOrigins.get(snd.entity);
            if (fallbackOrigin && (cl || inferredMarker)) {
              shotEntitiesThisFrame.add(snd.entity);
              if (cl && inferredMarker) cl.marker = inferredMarker;
              frameShots.push({
                id: nextShotId++,
                shooterId: cl?.id ?? '',
                marker: inferredMarker ?? cl?.marker ?? 'autococker',
                origin: [fallbackOrigin[0], fallbackOrigin[1], fallbackOrigin[2] + 18],
                dir: [1, 0, 0],
              });
            }
          } else {
            const fallbackOrigin = snd.pos ?? (snd.entity > 0 ? lastEntityOrigins.get(snd.entity) : undefined);
            if (inferredMarker && fallbackOrigin) {
              if (snd.entity > 0) shotEntitiesThisFrame.add(snd.entity);
              frameShots.push({
                id: nextShotId++,
                shooterId: '',
                marker: inferredMarker,
                origin: [fallbackOrigin[0], fallbackOrigin[1], fallbackOrigin[2]],
                dir: [1, 0, 0],
              });
            }
          }
          continue;
        }

        // 5b. Paint hit sound (`death/gothit*.wav`) -> player hit SplatEvent with `hitPlayerId`
        if (lowerSnd.includes('death/gothit') || lowerSnd.includes('gothit')) {
          if (frameSplats.length >= MAX_SPLATS_PER_FRAME) continue;
          const hitSnap =
            (snd.entity > 0 ? framePlayerByEntNum.get(snd.entity) : undefined) ??
            (snd.entity === povEntNum ? povSnapThisFrame ?? undefined : undefined);
          const hitClient =
            !hitSnap && snd.entity >= 1 && snd.entity <= 256
              ? clients.get(snd.entity - 1)
              : undefined;
          const hitPlayerId = hitSnap?.id ?? hitClient?.id;
          const hitTeam: TeamId = hitSnap?.team ?? hitClient?.team ?? 1;
          const hitOrigin =
            hitSnap?.origin ??
            snd.pos ??
            hitClient?.lastOrigin ??
            (snd.entity > 0 ? lastEntityOrigins.get(snd.entity) : undefined);
          if (hitPlayerId && hitOrigin && !hitSplatPlayersThisFrame.has(hitPlayerId)) {
            hitSplatPlayersThisFrame.add(hitPlayerId);
            const oppTeam: TeamId = hitTeam === 1 ? 2 : 1;
            frameSplats.push({
              id: nextSplatId++,
              origin: [hitOrigin[0], hitOrigin[1], hitOrigin[2] + 10],
              normal: [0, 0, 1],
              color: getTeamColor(teamColors, oppTeam),
              radius: 7,
              hitPlayerId,
            });
          }
          continue;
        }

        // 5c. Explicit world paint splat sound (`splat*.wav`, `paint/splat*`) with `snd.pos`
        if (lowerSnd.includes('splat') && snd.pos) {
          if (frameSplats.length >= MAX_SPLATS_PER_FRAME) continue;
          let nearExistingSplat = false;
          for (let s = 0; s < frameSplats.length; s++) {
            const sp = frameSplats[s];
            if (
              Math.hypot(
                sp.origin[0] - snd.pos[0],
                sp.origin[1] - snd.pos[1],
                sp.origin[2] - snd.pos[2],
              ) < WORLD_SPLAT_SOUND_DEDUP_DIST
            ) {
              nearExistingSplat = true;
              break;
            }
          }
          if (!nearExistingSplat) {
            frameSplats.push({
              id: nextSplatId++,
              origin: [snd.pos[0], snd.pos[1], snd.pos[2]],
              normal: [0, 0, 1],
              color: getTeamColor(teamColors, 1),
              radius: 6,
            });
          }
          continue;
        }

        // 5d. DP2 paint/smoke grenade bounce (`weapons/hgrenb1a.wav` / `hgrenb2a.wav`)
        if (lowerSnd.includes('hgrenb')) {
          if (frameGrenEvents.length >= MAX_GRENADE_EVENTS_PER_FRAME) continue;
          const proj = frameProjectiles.find((p) => p.id === snd.entity);
          const origin: Vec3 | null =
            snd.pos
              ? [snd.pos[0], snd.pos[1], snd.pos[2]]
              : proj
                ? [proj.origin[0], proj.origin[1], proj.origin[2]]
                : snd.entity > 0 && lastEntityOrigins.has(snd.entity)
                  ? [...lastEntityOrigins.get(snd.entity)!]
                  : null;
          if (origin) {
            frameGrenEvents.push({
              id: nextGrenEvId++,
              kind: 'bounce',
              origin,
              color: proj?.color ?? getTeamColor(teamColors, 1),
            });
          }
          continue;
        }

        // 5e. DP2 paint grenade burst/pop (`guns/oldgren.wav`) when TE burst was absent/outside PVS
        if (lowerSnd.includes('guns/oldgren') || lowerSnd.includes('oldgren')) {
          if (frameGrenEvents.length >= MAX_GRENADE_EVENTS_PER_FRAME) continue;
          const proj = frameProjectiles.find((p) => p.id === snd.entity);
          const origin: Vec3 | null =
            snd.pos
              ? [snd.pos[0], snd.pos[1], snd.pos[2]]
              : proj
                ? [proj.origin[0], proj.origin[1], proj.origin[2]]
                : snd.entity > 0 && lastEntityOrigins.has(snd.entity)
                  ? [...lastEntityOrigins.get(snd.entity)!]
                  : null;
          if (origin && !hasRecentDetonateNear(origin, relTimeMs)) {
            recordDetonate(origin, relTimeMs);
            frameGrenEvents.push({
              id: nextGrenEvId++,
              kind: 'detonate',
              origin,
              color: proj?.color ?? getTeamColor(teamColors, 1),
            });
          }
          continue;
        }

        // 5f. Flag & round audio timeline markers (deduped within 500ms against print/score markers)
        if (lowerSnd.includes('flag/flagget') || lowerSnd.includes('flagget')) {
          pushMarkerDedup({
            timeMs: relTimeMs,
            tick,
            frameIndex: fi,
            kind: 'grab',
            label: 'Flag Grabbed',
          });
        } else if (
          lowerSnd.includes('flag/flagcap') ||
          lowerSnd.includes('flagcap') ||
          lowerSnd.includes('flag/flaghan')
        ) {
          pushMarkerDedup({
            timeMs: relTimeMs,
            tick,
            frameIndex: fi,
            kind: 'capture',
            label: 'Flag Captured',
          });
        } else if (
          lowerSnd.includes('misc/whistle') ||
          lowerSnd.includes('whistle') ||
          lowerSnd.includes('start/start')
        ) {
          pushMarkerDedup({
            timeMs: relTimeMs,
            tick,
            frameIndex: fi,
            kind: 'round',
            label: `Round ${roundNumber}`,
          });
        }
      }
    }

    // 6. Populate reusable snapshot & encode via `@dp3/sim` `encodeBinarySnapshot`
    snap.tick = tick;
    snap.serverTimeMs = baseServerTimeMs + relTimeMs;
    snap.roundNumber = roundNumber;
    snap.roundTimerMs = Math.max(0, (stats[DM2_STAT.TIMELEFT] || 0) * 1000);
    snap.scores[1] = score1;
    snap.scores[2] = score2;
    if (activeTeamCount === 4) {
      snap.scores[3] = score3;
      snap.scores[4] = score4;
    }
    snap.players = framePlayers;
    snap.projectiles = frameProjectiles;
    snap.flags = frameFlags;
    snap.splats = frameSplats;
    snap.grenadeEvents = frameGrenEvents;
    snap.smokeClouds = frameSmokes;
    snap.shotEvents = frameShots;

    const payload = encodeBinarySnapshot(snap, playerIdToSlot, true);
    const isKeyframe = fi % kfInterval === 0 || (fi === segFrames.length - 1 && segFrames.length > 1);
    if (isKeyframe) {
      keyframes.push({
        frameIndex: fi,
        timeMs: relTimeMs,
        byteOffset: frameStreamBytes,
      });
    }
    frameStreamBytes += DEMO_FRAME_HEADER_BYTES + payload.byteLength;
    frames.push({
      timeMs: relTimeMs,
      tick,
      payload,
    });
  }

  // Assemble clean 1-based roster sorted by slot (prioritizing players who appeared in frames)
  const roster: RosterSlotMeta[] = [];
  for (const cl of clients.values()) {
    if (!cl.everActive && cl.clientIndex !== povClientIndex) continue;
    roster.push({
      slot: cl.slot,
      id: cl.id,
      name: cl.name,
      isBot: false,
      team: cl.team as RosterSlotMeta['team'],
      hopperMax: 200,
      kills: cl.kills,
      deaths: cl.deaths,
      captures: cl.captures,
      pingMs: cl.pingMs,
    });
  }
  roster.sort((a, b) => a.slot - b.slot);

  // Pick default POV: recorded POV camera/player whenever emitted (guarantees full PVS visibility!), else first roster slot
  const povEntry = clients.get(povClientIndex);
  let localPlayerId: string | null = null;
  if (povEntry && povEntry.everActive) {
    localPlayerId = povEntry.id;
  } else if (roster.length > 0) {
    localPlayerId = roster[0].id;
  }

  const durationMs = frames.length > 0 ? frames[frames.length - 1].timeMs : 0;

  const header: DemoHeader = {
    formatVersion: DEMO_FORMAT_VERSION,
    recordedAtIso: new Date().toISOString(),
    roomId: `dm2-${mapName}`,
    mapName,
    mapTitle,
    mode,
    ruleset: DEFAULT_ROOM_SETTINGS.ruleset,
    physicsPreset: DEFAULT_ROOM_SETTINGS.physicsPreset,
    lagCompMode: DEFAULT_ROOM_SETTINGS.lagCompMode,
    tickRate: Math.round(1000 / DM2_FRAME_INTERVAL_MS), // 10 Hz classic DP2 frames (smoothly interpolated at 180 Hz!)
    activeTeamCount,
    teamColors,
    allTeamColors,
    flagIds: flagIdList,
    platIds: [],
    roster,
    localPlayerId,
    durationMs,
    startTimeMs: baseServerTimeMs,
    markers,
    sourceFormat: 'dm2',
    ...(options.filename ? { sourceFilename: options.filename } : {}),
    dm2Stats: {
      protocol: seg?.serverData.protocol ?? parsed.serverData?.protocol ?? 34,
      packetCount: parsed.packetCount,
      rawFrameCount: parsed.frameCount,
      desyncCount: parsed.desyncCount,
    },
  };

  return {
    header,
    frames,
    keyframes,
    totalBytes: parsed.byteLength,
  };
}

/**
 * Convenience pipeline: parses raw Protocol-34 `.dm2` bytes and converts them directly
 * into a scrubbable `ParsedDemo` ready for `DemoPlayer` / `createDemoStudio()`.
 */
export function convertDm2BytesToParsedDemo(
  bytes: Uint8Array,
  options: Dm2ConvertOptions & ParseDm2Options = {},
): ParsedDemo {
  const parsed = parseDm2(bytes, {
    maxFrames: options.maxFrames,
    collectStuffTexts: options.collectStuffTexts ?? false,
    collectLayouts: options.collectLayouts ?? false,
    collectAreaBits: options.collectAreaBits ?? false,
  });
  return convertDm2ToParsedDemo(parsed, options);
}

/**
 * Format-agnostic demo decoder auto-detecting native DP3-Web `DP3D` `.dp3demo` containers
 * vs classic Quake II / DP2 Protocol-34 `.dm2` binary streams.
 */
export function decodeAnyDemo(
  bytes: Uint8Array,
  options: Dm2ConvertOptions & ParseDm2Options = {},
): ParsedDemo {
  if (!(bytes instanceof Uint8Array)) {
    throw new Error('Invalid demo input: expected Uint8Array.');
  }
  if (isDp3DemoBuffer(bytes)) {
    const parsed = decodeDemoContainer(bytes);
    if (options.filename && !parsed.header.sourceFilename) {
      parsed.header.sourceFilename = options.filename;
    }
    if (!parsed.header.sourceFormat) {
      parsed.header.sourceFormat = 'dp3demo';
    }
    return parsed;
  }
  if (isDm2Buffer(bytes)) {
    return convertDm2BytesToParsedDemo(bytes, options);
  }
  throw new Error(
    'Unrecognized demo file format: expected a DP3-Web .dp3demo ("DP3D") container or a classic DP2 Protocol-34 .dm2 stream.',
  );
}
