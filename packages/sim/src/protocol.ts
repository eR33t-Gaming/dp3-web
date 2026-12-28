import { BspPickupKind, TeamColor, Vec3 } from '@dp3/bsp';
import { PlatSnapshot, SplatSurface } from './mapDynamics.js';
import { BarrelId, MarkerId } from './markers.js';
import { RoomSettings } from './presets.js';

export type GameMode = 'ctf' | 'elim' | 'duel' | 'instagib';
export type ProjectileKind = 'ball' | 'grenade' | 'smoke';
export type SpectateMode = 'none' | 'chase' | 'free';
export type PickupKind = BspPickupKind;

export function isGameMode(value: unknown): value is GameMode {
  return value === 'ctf' || value === 'elim' || value === 'duel' || value === 'instagib';
}

export function isSpectateMode(value: unknown): value is SpectateMode {
  return value === 'none' || value === 'chase' || value === 'free';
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
  team: 1 | 2;
  alive: boolean;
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
  grenades?: number;
  smokeGrenades?: number;
  spectateMode?: SpectateMode;
  spectateTargetId?: string | null;
  kills: number;
  deaths: number;
  captures: number;
  pingMs: number;
  lastAckSeq: number;
  carryingFlagId: string | null;
  respawnMs: number;
}

export interface ProjectileSnapshot {
  id: number;
  ownerId: string;
  team: 1 | 2;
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
  team: 0 | 1 | 2;
  origin: Vec3;
  state: 'home' | 'carried' | 'dropped';
  carrierId: string | null;
}

export interface SplatEvent {
  id: number;
  origin: Vec3;
  normal: Vec3;
  color: TeamColor;
  radius: number;
  hitPlayerId?: string;
  shooterId?: string;
  grenadeBurst?: boolean;
  surface?: SplatSurface;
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
  team: 1 | 2;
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

export interface KillFeedEvent {
  id: number;
  killerName: string;
  killerTeam: 1 | 2;
  victimName: string;
  victimTeam: 1 | 2;
  marker: MarkerId;
  cause?: 'marker' | 'grenade';
  timestampMs: number;
}

export interface AnnouncementEvent {
  id: number;
  text: string;
  accent: TeamColor | 'neutral';
  timestampMs: number;
  kind?: 'flag' | 'round' | 'pickup' | 'grenade' | 'vote';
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
  scores: { 1: number; 2: number };
  teamColors: { 1: TeamColor; 2: TeamColor };
  roundNumber?: number;
  roundState?: 'active' | 'intermission';
  tick?: number;
  joinQuery?: string;
  humans?: string[];
  settings: RoomSettings;
}

export interface MapCatalogEntry {
  name: string;
  title: string;
  source: 'bsp' | 'builtin';
  gamemodeHint: 'ctf' | 'center_ctf' | 'elim';
  teamColors: { 1: TeamColor; 2: TeamColor };
  hasRemasteredMat: boolean;
  recommendedSky?: string;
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
  scores: { 1: number; 2: number };
  teamColors: { 1: TeamColor; 2: TeamColor };
  players: PlayerSnapshot[];
  projectiles: ProjectileSnapshot[];
  flags: FlagSnapshot[];
  splats: SplatEvent[];
  grenadeEvents: GrenadeEvent[];
  smokeClouds?: SmokeCloudSnapshot[];
  plats?: PlatSnapshot[];
  shotEvents?: ShotEvent[];
  matchOver?: boolean;
  voteState?: MapVoteState | null;
  kills: KillFeedEvent[];
  announcements: AnnouncementEvent[];
  rooms: RoomSummary[];
  pickupMask?: number[];
  settings?: RoomSettings;
}

export type ClientMessage =
  | { type: 'join'; name: string; roomId?: string; mapName?: string; mode?: GameMode; binary?: boolean }
  | { type: 'input'; input: PlayerInputPacket }
  | { type: 'switch_marker'; marker: MarkerId }
  | { type: 'switch_team' }
  | { type: 'switch_map'; mapName: string; mode?: GameMode }
  | { type: 'create_room'; mapName: string; mode: GameMode }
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
  team: 1 | 2;
  hopperMax: number;
  kills: number;
  deaths: number;
  captures: number;
  pingMs: number;
}

export type ServerMessage =
  | {
      type: 'welcome';
      playerId: string;
      roomId: string;
      mapName: string;
      mapSource: 'bsp' | 'builtin';
      tickRate: number;
      binaryEnabled?: boolean;
      settings: RoomSettings;
      maps: MapCatalogEntry[];
      rooms: RoomSummary[];
    }
  | {
      type: 'meta';
      roomId: string;
      mapName: string;
      mapTitle: string;
      mode: GameMode;
      teamColors: { 1: TeamColor; 2: TeamColor };
      settings: RoomSettings;
      flagIds: string[];
      platIds?: string[];
      roster: RosterMetaItem[];
      kills: KillFeedEvent[];
      announcements: AnnouncementEvent[];
      rooms: RoomSummary[];
      pickupMask?: number[];
      matchOver?: boolean;
      voteState?: MapVoteState | null;
    }
  | { type: 'snapshot'; snapshot: WorldSnapshot }
  | { type: 'pong'; clientTimeMs: number; serverTimeMs: number }
  | { type: 'server_ping'; nonce: number; serverTimeMs: number }
  | { type: 'error'; message: string };
