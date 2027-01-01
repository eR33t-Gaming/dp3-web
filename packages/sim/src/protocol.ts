import {
  DEFAULT_TEAM_COLORS,
  getTeamColor,
  isTeamId,
  type BreakableMaterial,
  type BspPickupKind,
  type TeamAliveMap,
  type TeamColor,
  type TeamColorsMap,
  type TeamId,
  type TeamScoresMap,
  type Vec3,
} from '@dp3/bsp';
import type { PlatSnapshot, SplatSurface } from './mapDynamics.js';
import type { BarrelId, MarkerId } from './markers.js';
import type { MedalEvent } from './medals.js';
import type { BotSkillPreset, RoomSettings } from './presets.js';

export { DEFAULT_TEAM_COLORS, getTeamColor, isTeamId };
export type {
  BotSkillPreset,
  BreakableMaterial,
  TeamAliveMap,
  TeamColorsMap,
  TeamId,
  TeamScoresMap,
};

export function getTeamScore(scores: TeamScoresMap | undefined, team: TeamId): number {
  return scores?.[team] ?? 0;
}

export function getTeamAlive(alive: TeamAliveMap | undefined, team: TeamId): number {
  return alive?.[team] ?? 0;
}

export type GameMode = 'ctf' | 'elim' | 'duel' | 'instagib' | 'koth' | 'tdm' | 'siege' | 'pong';
export type ModeRuntimeKind = 'koth' | 'tdm' | 'siege' | 'pong';
export type ProjectileKind = 'ball' | 'grenade' | 'smoke';
export type SpectateMode = 'none' | 'chase' | 'free' | 'auto';
export type PickupKind = BspPickupKind;

export interface ModeRuntimeState {
  kind: 'koth' | 'tdm' | 'siege' | 'pong';
  scoreLimit: number;
  // KOTH
  hillOrigin?: Vec3;
  hillRadius?: number;
  hillOwnerTeam?: TeamId | 0;
  hillCapturingTeam?: TeamId | 0;
  hillCaptureProgress?: number; // 0..1
  hillContested?: boolean;
  // Siege
  attackerTeam?: TeamId;
  defenderTeam?: TeamId;
  siegeTimeRemainingMs?: number;
  siegeObjectiveOrigin?: Vec3;
  siegeObjectiveRadius?: number;
  siegeBreachProgress?: number; // 0..1
  // Pong
  pongOrigin?: Vec3;
  pongVelocity?: Vec3;
  pongRadius?: number;
  pongLastTouchTeam?: TeamId | 0;
  pongGoalTeam1?: Vec3;
  pongGoalTeam2?: Vec3;
  pongGoalRadius?: number;
}

export type ChatScope = 'all' | 'team' | 'system';

export interface ChatMessageEvent {
  id: number;
  senderId: string;
  senderName: string;
  team: 0 | TeamId;
  teamColor: TeamColor | 'neutral';
  scope: ChatScope;
  text: string;
  timeMs: number;
}

export type Co2BottleSize = '12g' | '7oz' | '12oz' | '20oz';

export interface Co2SpareInventory {
  g12: number;
  oz7: number;
  oz12: number;
  oz20: number;
}

export type DropItemKind = 'gun' | 'flag' | 'co2' | 'hopper' | 'barrel';
export type DroppedItemKind = 'marker' | 'hopper' | 'barrel' | 'co2' | 'grenade' | 'smoke' | 'flag';
export type EliminatedPose = 'none' | 'hands_up' | 'kneel';

export interface DroppedItemSnapshot {
  id: number;
  kind: DroppedItemKind;
  subtype: string;
  team?: 0 | TeamId;
  color?: TeamColor;
  origin: Vec3;
  velocity: Vec3;
  yaw: number;
  grounded: boolean;
  ttlMs?: number;
}

export type DoorState = 'closed' | 'opening' | 'open' | 'closing';

export interface DoorSnapshot {
  id: string;
  modelIndex: number;
  originOffset: Vec3;
  mins: Vec3;
  maxs: Vec3;
  state: DoorState;
}

export interface BreakableSnapshot {
  id: string;
  modelIndex: number;
  mins: Vec3;
  maxs: Vec3;
  broken: boolean;
  health: number;
  maxHealth: number;
  material: BreakableMaterial;
}

export interface BreakableShatterEvent {
  id: number;
  breakableId: string;
  modelIndex: number;
  origin: Vec3;
  mins: Vec3;
  maxs: Vec3;
  material: BreakableMaterial;
  shooterId?: string;
  color?: TeamColor;
}

export function isGameMode(value: unknown): value is GameMode {
  return (
    value === 'ctf' ||
    value === 'elim' ||
    value === 'duel' ||
    value === 'instagib' ||
    value === 'koth' ||
    value === 'tdm' ||
    value === 'siege' ||
    value === 'pong'
  );
}

export function isSpectateMode(value: unknown): value is SpectateMode {
  return value === 'none' || value === 'chase' || value === 'free' || value === 'auto';
}

/** Horizontal muzzle setting. An absent or invalid value keeps legacy right-hand fire. */
export type MarkerHand = 0 | 1 | 2;

export function normalizeMarkerHand(value: unknown): MarkerHand {
  return value === 1 || value === 2 ? value : 0;
}

export interface PlayerInputPacket {
  seq: number;
  dtMs: number;
  forward: number;
  right: number;
  yaw: number;
  pitch: number;
  jump: boolean;
  crouch: boolean;
  fire: boolean;
  /** 0 right, 1 left, 2 centered with the viewmodel hidden. */
  hand?: MarkerHand;
  throwGrenade?: boolean;
  throwSmoke?: boolean;
  /** Optional cook duration in milliseconds (0..1450) when throwing a paint grenade. */
  grenadeCookMs?: number;
  marker?: MarkerId;
}

export interface PlayerSnapshot {
  id: string;
  name: string;
  isBot: boolean;
  team: TeamId;
  alive: boolean;
  isSpectator?: boolean;
  origin: Vec3;
  velocity: Vec3;
  yaw: number;
  pitch: number;
  ducked: boolean;
  onGround: boolean;
  jumpHeld: boolean;
  rampSliding: boolean;
  crouchSliding: boolean;
  marker: MarkerId;
  barrel: BarrelId;
  ammo: number;
  hopperMax: number;
  co2Percent: number;
  co2Size?: Co2BottleSize;
  co2Spares?: Co2SpareInventory;
  noAir?: boolean;
  co2SwappingMs?: number;
  eliminatedPose?: EliminatedPose;
  grenades?: number;
  smokeGrenades?: number;
  spectateMode?: SpectateMode;
  spectateTargetId?: string | null;
  kills: number;
  deaths: number;
  captures: number;
  returns?: number;
  assists?: number;
  streak?: number;
  bestStreak?: number;
  pingMs: number;
  lastAckSeq: number;
  carryingFlagId: string | null;
  respawnMs: number;
}

export interface ProjectileSnapshot {
  id: number;
  ownerId: string;
  team: TeamId;
  color: TeamColor;
  origin: Vec3;
  velocity: Vec3;
  kind?: ProjectileKind;
  fuseMs?: number;
}

export interface PickupSnapshot {
  id: string;
  kind: PickupKind;
  subtype: string;
  origin: Vec3;
  available: boolean;
}

export function isPickupAvailable(pickupMask: number[] | undefined, index: number): boolean {
  if (!pickupMask) return true;
  const word = pickupMask[index >>> 5];
  if (word === undefined) return true;
  return ((word >>> (index & 31)) & 1) !== 0;
}

export interface FlagSnapshot {
  id: string;
  team: 0 | TeamId;
  origin: Vec3;
  state: 'home' | 'carried' | 'dropped';
  carrierId: string | null;
}

export type HitZone = 'head' | 'torso' | 'arm_l' | 'arm_r' | 'leg';
export const HIT_ZONE_LIST: readonly HitZone[] = Object.freeze([
  'head',
  'torso',
  'arm_l',
  'arm_r',
  'leg',
]);

export interface SplatEvent {
  id: number;
  origin: Vec3;
  normal: Vec3;
  color: TeamColor;
  radius: number;
  hitPlayerId?: string;
  shooterId?: string;
  marker?: MarkerId;
  /** Pellet provenance for server analytics, distinct from the burst visual. */
  fromGrenade?: boolean;
  grenadeBurst?: boolean;
  surface?: SplatSurface;
  hitZone?: HitZone;
  hitLocalOffset?: Vec3;
}

export interface ShotEvent {
  id: number;
  shooterId: string;
  marker: MarkerId;
  origin: Vec3;
  dir: Vec3;
}

export type GrenadeEventKind = 'bounce' | 'detonate' | 'smoke_deploy';

export interface GrenadeEvent {
  id: number;
  kind: GrenadeEventKind;
  origin: Vec3;
  color: TeamColor;
}

export interface SmokeCloudSnapshot {
  id: number;
  origin: Vec3;
  radius: number;
  maxRadius: number;
  remainingMs: number;
  totalMs: number;
  team: TeamId;
  color: TeamColor;
}

export interface VoteCandidate {
  mapName: string;
  title: string;
  mode?: GameMode;
  votes: number;
}

export interface MapVoteState {
  kind: 'intermission' | 'callvote';
  reason: string;
  candidates: VoteCandidate[];
  voterCount: number;
  humanCount: number;
  remainingMs: number;
  totalMs: number;
  winnerMap?: string;
  winnerMode?: GameMode;
  callvoteKind?: 'map' | 'mode' | 'preset';
  callvoteValue?: string;
}

/** A shareable URL component only. Never use a callsign to assign a score. */
export function careerSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Public profile data. Account identifiers stay in the private score store. */
export interface PlayerCareer {
  name: string;
  aliases: string[];
  slug: string;
  stats: {
    matches: number;
    wins: number;
    kills: number;
    deaths: number;
    captures: number;
    bestStreak: number;
    bestKills: number;
    shotsFired: number;
    directHits: number;
  };
  recent: {
    matchId: string;
    mapName: string;
    mapTitle: string;
    mode: string;
    endedAtMs: number;
    result: -1 | 0 | 1;
    kills: number;
    deaths: number;
    captures: number;
    hasRecap: boolean;
  }[];
}

export interface KillFeedEvent {
  id: number;
  /** Authoritative attribution. Legacy feeds can still supply only labels. */
  killerId?: string;
  victimId?: string;
  killerName: string;
  killerTeam: TeamId;
  victimName: string;
  victimTeam: TeamId;
  marker: MarkerId;
  cause?: 'marker' | 'grenade';
  timestampMs: number;
}

export type ScrimPhase = 'warmup' | 'live' | 'halftime' | 'complete';

export interface ScrimState {
  isScrim: boolean;
  slug?: string;
  hostPlayerId?: string | null;
  botsEnabled: boolean;
  teamsLocked: boolean;
  readyRequired: boolean;
  readyPlayerIds: string[];
  halftimeAtScore?: number;
  halftimeSwapped?: boolean;
  phase: ScrimPhase;
}

export const SCRIM_SLUG_RE = /^[a-z0-9-]{2,32}$/;

export function normalizeScrimSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  return SCRIM_SLUG_RE.test(cleaned) ? cleaned : null;
}

export interface AnnouncementEvent {
  id: number;
  text: string;
  accent: TeamColor | 'neutral';
  timestampMs: number;
  kind?: 'flag' | 'round' | 'pickup' | 'grenade' | 'vote' | 'scrim' | 'mode';
  pickupKind?: PickupKind;
  flagAction?: 'grab' | 'capture' | 'return';
  actorId?: string;
}

export interface RoomSummary {
  id: string;
  name: string;
  mapName: string;
  mapTitle: string;
  mode: GameMode;
  maxPlayers: number;
  humanCount: number;
  botCount: number;
  activeTeamCount?: 2 | 4;
  scores: TeamScoresMap;
  teamColors: TeamColorsMap;
  roundNumber?: number;
  roundState?: 'active' | 'intermission';
  tick?: number;
  joinQuery?: string;
  humans?: string[];
  settings: RoomSettings;
  botSkill?: BotSkillPreset;
  scrim?: ScrimState;
}

export interface MapCatalogEntry {
  name: string;
  title: string;
  source: 'bsp' | 'builtin';
  gamemodeHint: 'ctf' | 'center_ctf' | 'elim';
  activeTeamCount?: 2 | 4;
  teamColors: TeamColorsMap;
  hasRemasteredMat: boolean;
  recommendedSky?: string;
  tags?: string[];
  /** Resolved once from the server's read-only mount. Older servers omit this. */
  assets?: {
    globalMaterials: boolean;
    entityOverlay: boolean;
    skyExtension: '.tga' | '.jpg' | '.png' | null;
    retailTextures: string[];
  };
}

export interface WorldSnapshot {
  tick: number;
  serverTimeMs: number;
  roomId: string;
  mapName: string;
  mapTitle: string;
  mode: GameMode;
  roundNumber: number;
  roundState: 'active' | 'intermission';
  roundTimerMs: number;
  activeTeamCount?: 2 | 4;
  scores: TeamScoresMap;
  teamColors: TeamColorsMap;
  aliveCounts?: TeamAliveMap;
  matchTimeRemainingMs?: number;
  roundCountdownMs?: number;
  mvpId?: string | null;
  players: PlayerSnapshot[];
  projectiles: ProjectileSnapshot[];
  flags: FlagSnapshot[];
  splats: SplatEvent[];
  grenadeEvents: GrenadeEvent[];
  smokeClouds?: SmokeCloudSnapshot[];
  plats?: PlatSnapshot[];
  droppedItems?: DroppedItemSnapshot[];
  doors?: DoorSnapshot[];
  breakables?: BreakableSnapshot[];
  shatterEvents?: BreakableShatterEvent[];
  shotEvents?: ShotEvent[];
  matchOver?: boolean;
  voteState?: MapVoteState | null;
  kills: KillFeedEvent[];
  /** Omitted by legacy servers. Present, even when empty, for authoritative medals. */
  medals?: MedalEvent[];
  announcements: AnnouncementEvent[];
  rooms: RoomSummary[];
  pickupMask?: number[];
  settings?: RoomSettings;
  scrim?: ScrimState;
  modeState?: ModeRuntimeState;
}

export type ClientMessage =
  | {
      type: 'join';
      name: string;
      /** Opaque one-use proof for guest score recovery, never a roster ID. */
      rejoinTicket?: string;
      roomId?: string;
      mapName?: string;
      mode?: GameMode;
      binary?: boolean;
      /** Decode long respawn timers in the high two player-extension bits. */
      longRespawns?: boolean;
      scrimSlug?: string;
      createNew?: boolean;
      spectate?: boolean;
    }
  | { type: 'leave_room' }
  | { type: 'voice_listen'; enabled: boolean }
  | { type: 'input'; input: PlayerInputPacket }
  | { type: 'switch_marker'; marker: MarkerId }
  | { type: 'switch_team' }
  | { type: 'join_team'; team: 0 | TeamId | 'auto' }
  | { type: 'chat'; scope: 'all' | 'team'; text: string }
  | { type: 'drop_item'; kind: DropItemKind }
  | { type: 'empty_co2' }
  | { type: 'switch_map'; mapName: string; mode?: GameMode }
  | { type: 'create_room'; name?: string; mapName: string; mode: GameMode; botSkill?: BotSkillPreset }
  | {
      type: 'create_scrim';
      name?: string;
      binary?: boolean;
      longRespawns?: boolean;
      rejoinTicket?: string;
      slug?: string;
      mapName?: string;
      mode?: GameMode;
      botsEnabled?: boolean;
      botSkill?: BotSkillPreset;
    }
  | { type: 'scrim_ready'; ready: boolean }
  | {
      type: 'scrim_config';
      botsEnabled?: boolean;
      teamsLocked?: boolean;
      readyRequired?: boolean;
      halftimeAtScore?: number;
      swapSides?: boolean;
      startNow?: boolean;
      resetWarmup?: boolean;
    }
  | { type: 'update_settings'; settings: Partial<RoomSettings> }
  | { type: 'spectate_cycle'; dir?: 1 | -1 }
  | { type: 'spectate_mode'; mode?: SpectateMode }
  | { type: 'cast_vote'; mapName?: string; candidateIndex?: number; accept?: boolean }
  | { type: 'callvote'; kind: 'map' | 'mode' | 'preset'; value: string }
  | { type: 'ping'; clientTimeMs: number; rttMs?: number }
  | { type: 'server_pong'; nonce: number };

export interface RosterMetaItem {
  slot: number;
  id: string;
  name: string;
  isBot: boolean;
  team: TeamId;
  isSpectator?: boolean;
  hopperMax: number;
  kills: number;
  deaths: number;
  captures: number;
  returns?: number;
  assists?: number;
  streak?: number;
  bestStreak?: number;
  pingMs: number;
}

export type ServerMessage =
  | {
      type: 'welcome';
      playerId: string;
      /** Sent only to the joining connection, excluded from snapshots and room metadata. */
      rejoinTicket?: string;
      roomId: string;
      mapName: string;
      mapSource: 'bsp' | 'builtin';
      tickRate: number;
      binaryEnabled?: boolean;
      teamVoiceVersion?: 1;
      /** Absent on servers that always launch from the right. */
      markerHandVersion?: 1;
      settings: RoomSettings;
      maps: MapCatalogEntry[];
      rooms: RoomSummary[];
      scrim?: ScrimState;
    }
  | {
      type: 'meta';
      roomId: string;
      mapName: string;
      mapTitle: string;
      mode: GameMode;
      activeTeamCount?: 2 | 4;
      teamColors: TeamColorsMap;
      aliveCounts?: TeamAliveMap;
      matchTimeRemainingMs?: number;
      roundCountdownMs?: number;
      mvpId?: string | null;
      settings: RoomSettings;
      flagIds: string[];
      platIds?: string[];
      doorIds?: string[];
      breakableIds?: string[];
      roster: RosterMetaItem[];
      kills: KillFeedEvent[];
      medals?: MedalEvent[];
      announcements: AnnouncementEvent[];
      rooms: RoomSummary[];
      pickupMask?: number[];
      matchOver?: boolean;
      voteState?: MapVoteState | null;
      scrim?: ScrimState;
    }
  | { type: 'snapshot'; snapshot: WorldSnapshot }
  | { type: 'chat'; event: ChatMessageEvent }
  | { type: 'pong'; clientTimeMs: number; serverTimeMs: number }
  | { type: 'server_ping'; nonce: number; serverTimeMs: number }
  | { type: 'error'; message: string; code?: 'identity' };
