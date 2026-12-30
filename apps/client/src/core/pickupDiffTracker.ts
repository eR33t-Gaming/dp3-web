/**
 * Pure, zero-GC-in-steady-state `WorldSnapshot` diff tracker for floor pickup
 * toasts and combat micro-medals on `localPlayerId`.
 *
 * Works identically in live multiplayer and Solo Practice with zero server
 * protocol changes and zero DOM, Web Audio, Three.js, or server imports.
 */

import {
  BARREL_RANK,
  CO2_BOTTLE_PROFILES,
  MARKER_PROFILES,
  MARKER_RANK,
  type Co2BottleSize,
  type MarkerId,
  type PlayerSnapshot,
  type WorldSnapshot,
} from '@dp3/sim';

export const DEFAULT_MULTI_TAG_WINDOW_MS = 4500;
export const DEFAULT_MANUAL_SWITCH_SUPPRESS_MS = 1200;

export type PickupToastKind = 'marker' | 'barrel' | 'hopper' | 'co2' | 'grenade' | 'smoke';
export type CombatMedalKind =
  | 'headshot'
  | 'one_ball'
  | 'double_tag'
  | 'triple_tag'
  | 'flag_save'
  | 'flag_capture';
export type PickupDiffCategory = 'pickup' | 'medal';

/**
 * Flat, fixed-shape mutable event struct reused from a pre-allocated pool so
 * steady-state `diff()` / `step()` calls incur zero heap allocations.
 */
export interface PickupDiffEvent {
  category: PickupDiffCategory;
  kind: PickupToastKind | CombatMedalKind;
  label: string;
  detail: string;
  accent: string;
  count: number;
  timestampMs: number;
  itemId: string;
}

export interface PickupDiffTrackerOptions {
  /** Rolling time window in ms for Double/Triple Tag medals (default `4500`). */
  multiTagWindowMs?: number;
  /** Suppression window in ms after `notifyManualMarkerSwitch()` (default `1200`). */
  manualSwitchSuppressMs?: number;
}

/** Optional extended player snapshot fields supported seamlessly when present. */
export type ExtendedPlayerSnapshot = PlayerSnapshot & {
  ownedMarkers?: readonly MarkerId[];
  inventory?: readonly MarkerId[];
  co2Tier?: Co2BottleSize;
};

const EVENT_POOL_CAPACITY = 24;
const MAX_TRACKED_CARRIERS = 4;

const MARKER_LIST: readonly MarkerId[] = [
  'pgp',
  'trracer',
  'stingray',
  'vm68',
  'spyder',
  'carbine',
  'autococker',
  'automag',
];

const MARKER_BIT: Readonly<Record<MarkerId, number>> = {
  pgp: 1 << 0,
  trracer: 1 << 1,
  stingray: 1 << 2,
  vm68: 1 << 3,
  spyder: 1 << 4,
  carbine: 1 << 5,
  autococker: 1 << 6,
  automag: 1 << 7,
};

const MARKER_LABELS: Readonly<Record<MarkerId, string>> = {
  pgp: MARKER_PROFILES.pgp.name,
  trracer: MARKER_PROFILES.trracer.name,
  stingray: MARKER_PROFILES.stingray.name,
  vm68: MARKER_PROFILES.vm68.name,
  spyder: MARKER_PROFILES.spyder.name,
  carbine: MARKER_PROFILES.carbine.name,
  autococker: MARKER_PROFILES.autococker.name,
  automag: MARKER_PROFILES.automag.name,
};

const CO2_LABELS: Readonly<Record<Co2BottleSize, string>> = {
  '12g': '12g CO₂',
  '7oz': '7oz CO₂',
  '12oz': '12oz CO₂',
  '20oz': '20oz CO₂',
};

const ACCENT_PICKUP_MARKER = '#f59e0b';
const ACCENT_PICKUP_BARREL = '#38bdf8';
const ACCENT_PICKUP_HOPPER = '#22c55e';
const ACCENT_PICKUP_CO2 = '#06b6d4';
const ACCENT_PICKUP_GRENADE = '#fb7185';
const ACCENT_PICKUP_SMOKE = '#94a3b8';

const ACCENT_MEDAL_HEADSHOT = '#ef4444';
const ACCENT_MEDAL_ONE_BALL = '#facc15';
const ACCENT_MEDAL_DOUBLE_TAG = '#fb923c';
const ACCENT_MEDAL_TRIPLE_TAG = '#c084fc';
const ACCENT_MEDAL_FLAG_SAVE = '#38bdf8';
const ACCENT_MEDAL_FLAG_CAPTURE = '#22c55e';

function getBarrelRank(barrel: string | undefined): number {
  if (!barrel) return 0;
  switch (barrel) {
    case 'none':
      return BARREL_RANK.none;
    case 'brass':
      return BARREL_RANK.brass;
    case 'chrome':
      return BARREL_RANK.chrome;
    case 'steel':
    case 'stainless':
      return BARREL_RANK.steel;
    case 'rifled':
      return BARREL_RANK.steel + 1;
    default:
      return 0;
  }
}

function getBarrelLabel(barrel: string): string {
  switch (barrel) {
    case 'brass':
      return 'Brass Barrel';
    case 'chrome':
      return 'Chrome Barrel';
    case 'steel':
    case 'stainless':
      return 'Steel Barrel';
    case 'rifled':
      return 'Rifled Barrel';
    default:
      return 'Barrel Upgrade';
  }
}

function getHopperLabel(hopperMax: number): string {
  switch (hopperMax) {
    case 100:
      return '100-Ball Hopper';
    case 150:
      return '150-Ball Hopper';
    case 200:
      return '200-Ball Hopper';
    case 250:
      return '250-Ball Hopper';
    case 300:
      return '300-Ball Hopper';
    case 400:
      return '400-Ball Hopper';
    default:
      return `${hopperMax}-Ball Hopper`;
  }
}

function getHopperItemId(hopperMax: number): string {
  switch (hopperMax) {
    case 100:
      return '100';
    case 150:
      return '150';
    case 200:
      return '200';
    case 250:
      return '250';
    case 300:
      return '300';
    case 400:
      return '400';
    default:
      return String(hopperMax);
  }
}

function getGrenadeDetail(delta: number): string {
  if (delta === 1) return '+1 Grenade';
  if (delta === 2) return '+2 Grenades';
  return `+${delta} Grenades`;
}

function getSmokeDetail(delta: number): string {
  if (delta === 1) return '+1 Smoke';
  if (delta === 2) return '+2 Smoke';
  return `+${delta} Smoke`;
}

function getCo2Rank(size: Co2BottleSize): number {
  return CO2_BOTTLE_PROFILES[size]?.rank ?? 3;
}

function resolveCo2Size(player: ExtendedPlayerSnapshot): Co2BottleSize {
  return player.co2Tier ?? player.co2Size ?? '12oz';
}

function isPlayerSpectating(player: PlayerSnapshot): boolean {
  return Boolean(player.isSpectator) || (player.spectateMode !== undefined && player.spectateMode !== 'none');
}

function computeOwnedMarkersMask(list: readonly MarkerId[] | undefined): number {
  if (!list || list.length === 0) return 0;
  let mask = 0;
  for (let i = 0; i < list.length; i++) {
    const bit = MARKER_BIT[list[i]];
    if (bit !== undefined) mask |= bit;
  }
  return mask;
}

function parseMarkerFromAnnouncementText(text: string, fallback: MarkerId): MarkerId {
  const lower = text.toLowerCase();
  if (lower.includes('automag')) return 'automag';
  if (lower.includes('autococker')) return 'autococker';
  if (lower.includes('carbine')) return 'carbine';
  if (lower.includes('vm-68') || lower.includes('vm68')) return 'vm68';
  if (lower.includes('spyder')) return 'spyder';
  if (lower.includes('stingray')) return 'stingray';
  if (lower.includes('trracer')) return 'trracer';
  if (lower.includes('pgp')) return 'pgp';
  return fallback;
}

function parseBarrelFromAnnouncementText(text: string, fallback: string): string {
  const lower = text.toLowerCase();
  if (lower.includes('rifled')) return 'rifled';
  if (lower.includes('steel') || lower.includes('stainless')) return 'steel';
  if (lower.includes('chrome')) return 'chrome';
  if (lower.includes('brass')) return 'brass';
  return fallback;
}

function parseCo2SizeFromAnnouncementText(text: string, fallback: Co2BottleSize): Co2BottleSize {
  const lower = text.toLowerCase();
  if (lower.includes('20oz')) return '20oz';
  if (lower.includes('12oz')) return '12oz';
  if (lower.includes('7oz')) return '7oz';
  if (lower.includes('12g')) return '12g';
  return fallback;
}

function maxEventId<T extends { readonly id: number }>(items: readonly T[] | undefined): number {
  if (!items || items.length === 0) return -1;
  let maxId = -1;
  for (let i = 0; i < items.length; i++) {
    const id = items[i].id;
    if (id > maxId) maxId = id;
  }
  return maxId;
}

function findLocalPlayer(
  players: readonly PlayerSnapshot[],
  localPlayerId: string,
): ExtendedPlayerSnapshot | null {
  for (let i = 0; i < players.length; i++) {
    if (players[i].id === localPlayerId) {
      return players[i] as ExtendedPlayerSnapshot;
    }
  }
  return null;
}

function createEmptyEvent(): PickupDiffEvent {
  return {
    category: 'pickup',
    kind: 'marker',
    label: '',
    detail: '',
    accent: '',
    count: 1,
    timestampMs: 0,
    itemId: '',
  };
}

export class PickupDiffTracker {
  private readonly multiTagWindowMs: number;
  private readonly manualSwitchSuppressMs: number;

  // Pre-allocated zero-GC event pool and reusable step() array
  private readonly eventPool: PickupDiffEvent[];
  private readonly stepOutput: PickupDiffEvent[] = [];
  private readonly collectStepEvent: (event: Readonly<PickupDiffEvent>) => void;
  private poolCursor = 0;

  // Context & baseline tracking
  private seeded = false;
  private lastLocalPlayerId = '';
  private lastRoomId = '';
  private lastMapName = '';
  private lastRoundNumber = -1;
  private lastRoundState: 'active' | 'intermission' | '' = '';
  private lastServerTimeMs = 0;

  // Player baseline state
  private prevAlive = false;
  private prevIsSpectator = false;
  private prevMarker: MarkerId = 'autococker';
  private prevBarrel: string = 'none';
  private prevHopperMax = 0;
  private prevAmmo = 0;
  private prevCo2Size: Co2BottleSize = '12oz';
  private prevCo2Percent = 100;
  private prevNoAir = false;
  private prevCo2SwappingMs = 0;
  private pendingAutoSwapFromSpares = false;
  private hasPrevCo2Spares = false;
  private prevSpareG12 = 0;
  private prevSpareOz7 = 0;
  private prevSpareOz12 = 0;
  private prevSpareOz20 = 0;
  private prevGrenades = 0;
  private prevSmokeGrenades = 0;
  private prevKills = 0;
  private prevCaptures = 0;
  private prevReturns = 0;

  // Per-life marker ownership/seen bitmasks (8-bit scalar, zero Set/Map)
  private seenMarkersMask = 0;
  private hasPrevOwnedMask = false;
  private prevOwnedMarkersMask = 0;

  // Manual marker switch suppression
  private manualSwitchMarker: MarkerId | null = null;
  private manualSwitchUntilMs = -Infinity;
  private manualSwitchPendingAnchor = false;

  // Combat micro-medal scalar tracking
  private lastSplatId = -1;
  private lastShotId = -1;
  private lastAnnouncementId = -1;
  private lastKillFeedId = -1;
  private shotsSinceLastKill = 0;
  private multiTagCount = 0;
  private lastKillTimeMs = -Infinity;

  // Fixed 4-slot enemy flag-carrier tracking (zero Map/Set!)
  private readonly prevEnemyCarrierIds: [string, string, string, string] = ['', '', '', ''];
  private readonly prevEnemyCarrierNames: [string, string, string, string] = ['', '', '', ''];
  private prevEnemyCarrierCount = 0;

  constructor(options: PickupDiffTrackerOptions = {}) {
    const windowMs = options.multiTagWindowMs;
    this.multiTagWindowMs =
      typeof windowMs === 'number' && Number.isFinite(windowMs) && windowMs >= 0
        ? windowMs
        : DEFAULT_MULTI_TAG_WINDOW_MS;

    const suppressMs = options.manualSwitchSuppressMs;
    this.manualSwitchSuppressMs =
      typeof suppressMs === 'number' && Number.isFinite(suppressMs) && suppressMs >= 0
        ? suppressMs
        : DEFAULT_MANUAL_SWITCH_SUPPRESS_MS;

    this.eventPool = new Array<PickupDiffEvent>(EVENT_POOL_CAPACITY);
    for (let i = 0; i < EVENT_POOL_CAPACITY; i++) {
      this.eventPool[i] = createEmptyEvent();
    }
    this.collectStepEvent = (event: Readonly<PickupDiffEvent>): void => {
      this.stepOutput.push(event as PickupDiffEvent);
    };
  }

  /**
   * Suppresses false marker pickup toasts when the user manually swaps weapons
   * via `1`–`8` or scroll wheel, and marks `marker` as seen for the current life.
   */
  public notifyManualMarkerSwitch(marker: MarkerId, nowMs?: number): void {
    const bit = MARKER_BIT[marker];
    if (bit !== undefined) {
      this.seenMarkersMask |= bit;
    }
    this.manualSwitchMarker = marker;
    if (typeof nowMs === 'number' && Number.isFinite(nowMs)) {
      this.manualSwitchUntilMs = nowMs + this.manualSwitchSuppressMs;
      this.manualSwitchPendingAnchor = false;
    } else if (this.seeded && Number.isFinite(this.lastServerTimeMs)) {
      this.manualSwitchUntilMs = this.lastServerTimeMs + this.manualSwitchSuppressMs;
      this.manualSwitchPendingAnchor = false;
    } else {
      this.manualSwitchUntilMs = Infinity;
      this.manualSwitchPendingAnchor = true;
    }
  }

  /**
   * Full clean reset for respawn, map change, room change, or replay entry.
   */
  public reset(): void {
    this.seeded = false;
    this.lastLocalPlayerId = '';
    this.lastRoomId = '';
    this.lastMapName = '';
    this.lastRoundNumber = -1;
    this.lastRoundState = '';
    this.lastServerTimeMs = 0;

    this.prevAlive = false;
    this.prevIsSpectator = false;
    this.prevMarker = 'autococker';
    this.prevBarrel = 'none';
    this.prevHopperMax = 0;
    this.prevAmmo = 0;
    this.prevCo2Size = '12oz';
    this.prevCo2Percent = 100;
    this.prevNoAir = false;
    this.prevCo2SwappingMs = 0;
    this.pendingAutoSwapFromSpares = false;
    this.hasPrevCo2Spares = false;
    this.prevSpareG12 = 0;
    this.prevSpareOz7 = 0;
    this.prevSpareOz12 = 0;
    this.prevSpareOz20 = 0;
    this.prevGrenades = 0;
    this.prevSmokeGrenades = 0;
    this.prevKills = 0;
    this.prevCaptures = 0;
    this.prevReturns = 0;

    this.seenMarkersMask = 0;
    this.hasPrevOwnedMask = false;
    this.prevOwnedMarkersMask = 0;
    this.clearManualSwitch();

    this.lastSplatId = -1;
    this.lastShotId = -1;
    this.lastAnnouncementId = -1;
    this.lastKillFeedId = -1;
    this.shotsSinceLastKill = 0;
    this.multiTagCount = 0;
    this.lastKillTimeMs = -Infinity;

    this.prevEnemyCarrierCount = 0;
    for (let i = 0; i < MAX_TRACKED_CARRIERS; i++) {
      this.prevEnemyCarrierIds[i] = '';
      this.prevEnemyCarrierNames[i] = '';
    }
    this.poolCursor = 0;
    this.stepOutput.length = 0;
  }

  /**
   * Diffs `snapshot` against the previous baseline for `localPlayerId` and
   * invokes `onEvent` synchronously with pre-allocated event structs.
   * Returns the number of events emitted (0 allocations in steady state).
   */
  public diff(
    snapshot: WorldSnapshot,
    localPlayerId: string | null,
    onEvent: (event: Readonly<PickupDiffEvent>) => void,
  ): number {
    this.poolCursor = 0;

    if (!snapshot || !localPlayerId) {
      if (this.seeded) this.reset();
      return 0;
    }

    const curr = findLocalPlayer(snapshot.players, localPlayerId);
    if (!curr) {
      if (this.seeded) this.reset();
      return 0;
    }

    const nowMs = Number.isFinite(snapshot.serverTimeMs) ? snapshot.serverTimeMs : 0;
    const currIsSpec = isPlayerSpectating(curr);

    const contextChanged =
      !this.seeded ||
      localPlayerId !== this.lastLocalPlayerId ||
      snapshot.roomId !== this.lastRoomId ||
      snapshot.mapName !== this.lastMapName;

    const roundReset =
      !contextChanged &&
      (snapshot.roundNumber !== this.lastRoundNumber ||
        (this.lastRoundState === 'intermission' && snapshot.roundState !== 'intermission'));

    const respawned = !contextChanged && !this.prevAlive && curr.alive;
    const spectatorToggled = !contextChanged && this.prevIsSpectator !== currIsSpec;

    if (contextChanged || roundReset || respawned || spectatorToggled || currIsSpec) {
      this.seedBaseline(snapshot, curr, localPlayerId, currIsSpec, contextChanged);
      return 0;
    }

    // Anchor any deferred manual-switch timestamp once clock is live
    if (this.manualSwitchPendingAnchor) {
      this.manualSwitchUntilMs = nowMs + this.manualSwitchSuppressMs;
      this.manualSwitchPendingAnchor = false;
    }

    // Per-tick deduplication flags (scalars, zero allocations)
    let emittedMarkerMask = 0;
    let emittedBarrel = false;
    let emittedHopper = false;
    let emittedCo2 = false;
    let emittedFlagSave = false;
    let emittedFlagCapture = false;

    // -----------------------------------------------------------------------
    // 1. Scan new announcements (high-water ID dedup)
    // -----------------------------------------------------------------------
    let annMarkerPickup: MarkerId | null = null;
    let annBarrelPickup: string | null = null;
    let annHopperPickup = false;
    let annCo2Pickup: Co2BottleSize | null = null;
    let annFlagSave = false;
    let annFlagCapture = false;

    const announcements = snapshot.announcements;
    if (announcements && announcements.length > 0) {
      let maxAnnId = this.lastAnnouncementId;
      for (let i = 0; i < announcements.length; i++) {
        const ann = announcements[i];
        if (ann.id <= this.lastAnnouncementId) continue;
        if (ann.id > maxAnnId) maxAnnId = ann.id;
        if (ann.actorId !== localPlayerId) continue;

        if (ann.kind === 'pickup') {
          if (ann.pickupKind === 'marker') {
            annMarkerPickup = parseMarkerFromAnnouncementText(ann.text, curr.marker);
          } else if (ann.pickupKind === 'barrel') {
            annBarrelPickup = parseBarrelFromAnnouncementText(ann.text, curr.barrel);
          } else if (ann.pickupKind === 'hopper') {
            annHopperPickup = true;
          } else if (ann.pickupKind === 'co2') {
            annCo2Pickup = parseCo2SizeFromAnnouncementText(ann.text, resolveCo2Size(curr));
          }
        } else if (ann.kind === 'flag') {
          if (ann.flagAction === 'return') {
            annFlagSave = true;
          } else if (ann.flagAction === 'capture') {
            annFlagCapture = true;
          }
        }
      }
      this.lastAnnouncementId = maxAnnId;
    }

    // -----------------------------------------------------------------------
    // 2. Floor Pickup Detection (only while alive)
    // -----------------------------------------------------------------------
    const currCo2Size = resolveCo2Size(curr);
    const currBarrel: string = curr.barrel;
    const currGrenades = curr.grenades ?? 0;
    const currSmokeGrenades = curr.smokeGrenades ?? 0;

    const ownedList = curr.ownedMarkers ?? curr.inventory;
    const hasCurrOwnedList = ownedList !== undefined;
    const currOwnedMask = hasCurrOwnedList ? computeOwnedMarkersMask(ownedList) : 0;

    if (curr.alive) {
      // 2a. Marker pickup
      const manualSuppressed =
        this.manualSwitchMarker === curr.marker && nowMs <= this.manualSwitchUntilMs;

      if (hasCurrOwnedList && this.hasPrevOwnedMask) {
        const newlyOwned = currOwnedMask & ~this.prevOwnedMarkersMask;
        if (newlyOwned !== 0) {
          for (let i = 0; i < MARKER_LIST.length; i++) {
            const mId = MARKER_LIST[i];
            const bit = MARKER_BIT[mId];
            if ((newlyOwned & bit) === 0) continue;
            const isManualTarget =
              this.manualSwitchMarker === mId && nowMs <= this.manualSwitchUntilMs;
            this.seenMarkersMask |= bit;
            if (!isManualTarget && (emittedMarkerMask & bit) === 0) {
              emittedMarkerMask |= bit;
              this.emit(
                onEvent,
                'pickup',
                'marker',
                MARKER_LABELS[mId],
                'Marker Equipped',
                ACCENT_PICKUP_MARKER,
                1,
                nowMs,
                mId,
              );
            }
          }
        }
      }

      if (annMarkerPickup !== null) {
        const bit = MARKER_BIT[annMarkerPickup];
        this.seenMarkersMask |= bit;
        const isManualTarget =
          this.manualSwitchMarker === annMarkerPickup && nowMs <= this.manualSwitchUntilMs;
        if (!isManualTarget && (emittedMarkerMask & bit) === 0) {
          emittedMarkerMask |= bit;
          this.emit(
            onEvent,
            'pickup',
            'marker',
            MARKER_LABELS[annMarkerPickup],
            'Marker Equipped',
            ACCENT_PICKUP_MARKER,
            1,
            nowMs,
            annMarkerPickup,
          );
        }
      } else if (curr.marker !== this.prevMarker) {
        const currBit = MARKER_BIT[curr.marker];
        const prevRank = MARKER_RANK[this.prevMarker] ?? 0;
        const currRank = MARKER_RANK[curr.marker] ?? 0;
        if (
          !manualSuppressed &&
          (this.seenMarkersMask & currBit) === 0 &&
          (emittedMarkerMask & currBit) === 0 &&
          currRank > prevRank
        ) {
          emittedMarkerMask |= currBit;
          this.emit(
            onEvent,
            'pickup',
            'marker',
            MARKER_LABELS[curr.marker],
            'Marker Equipped',
            ACCENT_PICKUP_MARKER,
            1,
            nowMs,
            curr.marker,
          );
        }
      }
      this.seenMarkersMask |= MARKER_BIT[curr.marker];

      // 2b. Barrel upgrade (strictly rank increase or explicit barrel announcement)
      const prevBarrelRank = getBarrelRank(this.prevBarrel);
      const currBarrelRank = getBarrelRank(currBarrel);
      if (currBarrelRank > prevBarrelRank) {
        emittedBarrel = true;
        this.emit(
          onEvent,
          'pickup',
          'barrel',
          getBarrelLabel(currBarrel),
          'Barrel Upgrade',
          ACCENT_PICKUP_BARREL,
          1,
          nowMs,
          currBarrel,
        );
      } else if (annBarrelPickup !== null && getBarrelRank(annBarrelPickup) > 0 && !emittedBarrel) {
        emittedBarrel = true;
        this.emit(
          onEvent,
          'pickup',
          'barrel',
          getBarrelLabel(annBarrelPickup),
          'Barrel Upgrade',
          ACCENT_PICKUP_BARREL,
          1,
          nowMs,
          annBarrelPickup,
        );
      }

      // 2c. Hopper upgrade (guarded against marker-switch-induced hopper capacity jumps!)
      if (annHopperPickup) {
        emittedHopper = true;
        this.emit(
          onEvent,
          'pickup',
          'hopper',
          getHopperLabel(curr.hopperMax),
          'Hopper Upgrade',
          ACCENT_PICKUP_HOPPER,
          1,
          nowMs,
          getHopperItemId(curr.hopperMax),
        );
      } else if (curr.hopperMax > this.prevHopperMax) {
        let isRealHopperUpgrade = true;
        if (curr.marker !== this.prevMarker) {
          const markerCap = MARKER_PROFILES[curr.marker]?.hopperCapacity ?? 200;
          const threshold =
            this.prevHopperMax > markerCap ? this.prevHopperMax : markerCap;
          isRealHopperUpgrade = curr.hopperMax > threshold;
        }
        if (isRealHopperUpgrade && !emittedHopper) {
          emittedHopper = true;
          this.emit(
            onEvent,
            'pickup',
            'hopper',
            getHopperLabel(curr.hopperMax),
            'Hopper Upgrade',
            ACCENT_PICKUP_HOPPER,
            1,
            nowMs,
            getHopperItemId(curr.hopperMax),
          );
        }
      }

      // 2d. CO2 pickup (spare increase, direct-load floor pickup w/ auto-swap guard, or announcement)
      const currSpares = curr.co2Spares;
      const currNoAir = Boolean(curr.noAir);
      const currSwappingMs = curr.co2SwappingMs ?? 0;
      const prevSpareTotal =
        this.prevSpareG12 + this.prevSpareOz7 + this.prevSpareOz12 + this.prevSpareOz20;
      const currSpareTotal = currSpares
        ? currSpares.g12 + currSpares.oz7 + currSpares.oz12 + currSpares.oz20
        : prevSpareTotal;
      const sparesDecreased =
        this.hasPrevCo2Spares && currSpares !== undefined && currSpareTotal < prevSpareTotal;

      // Track multi-tick auto-swap initiated from spares (`startCo2Swap` decrements spares at swap start)
      if (sparesDecreased && currSwappingMs > 0) {
        this.pendingAutoSwapFromSpares = true;
      }
      const completingAutoSwapFromSpares =
        this.pendingAutoSwapFromSpares && currSwappingMs === 0;
      if (completingAutoSwapFromSpares) {
        this.pendingAutoSwapFromSpares = false;
      }

      if (this.hasPrevCo2Spares && currSpares) {
        const d20 = currSpares.oz20 - this.prevSpareOz20;
        const d12 = currSpares.oz12 - this.prevSpareOz12;
        const d7 = currSpares.oz7 - this.prevSpareOz7;
        const d12g = currSpares.g12 - this.prevSpareG12;
        const totalGain =
          (d20 > 0 ? d20 : 0) +
          (d12 > 0 ? d12 : 0) +
          (d7 > 0 ? d7 : 0) +
          (d12g > 0 ? d12g : 0);

        if (totalGain > 0) {
          const pickedTier: Co2BottleSize =
            d20 > 0 ? '20oz' : d12 > 0 ? '12oz' : d7 > 0 ? '7oz' : '12g';
          emittedCo2 = true;
          this.emit(
            onEvent,
            'pickup',
            'co2',
            CO2_LABELS[pickedTier],
            'Spare Tank',
            ACCENT_PICKUP_CO2,
            totalGain,
            nowMs,
            pickedTier,
          );
        }
      }

      if (!emittedCo2 && !sparesDecreased && !completingAutoSwapFromSpares) {
        // Direct-load floor pickup (`collectCo2Bottle` loads directly into active tank when
        // empty/noAir/swapping OR strictly larger bottle while partially spent)
        const wasEmptyOrSwapping =
          this.prevNoAir || this.prevCo2Percent <= 0 || this.prevCo2SwappingMs > 0;
        const refilledDirect =
          wasEmptyOrSwapping &&
          !currNoAir &&
          currSwappingMs === 0 &&
          curr.co2Percent > this.prevCo2Percent;
        const upgradedDirect =
          getCo2Rank(currCo2Size) > getCo2Rank(this.prevCo2Size) &&
          (this.prevCo2Percent < 100 || curr.co2Percent >= this.prevCo2Percent);

        if (refilledDirect || upgradedDirect) {
          emittedCo2 = true;
          this.emit(
            onEvent,
            'pickup',
            'co2',
            CO2_LABELS[currCo2Size],
            'CO₂ Loaded',
            ACCENT_PICKUP_CO2,
            1,
            nowMs,
            currCo2Size,
          );
        }
      }

      if (!emittedCo2 && annCo2Pickup !== null) {
        emittedCo2 = true;
        this.emit(
          onEvent,
          'pickup',
          'co2',
          CO2_LABELS[annCo2Pickup],
          'CO₂ Tank',
          ACCENT_PICKUP_CO2,
          1,
          nowMs,
          annCo2Pickup,
        );
      }

      // 2e. Paint Grenades & Smoke Grenades
      if (currGrenades > this.prevGrenades) {
        const delta = currGrenades - this.prevGrenades;
        this.emit(
          onEvent,
          'pickup',
          'grenade',
          'Paint Grenade',
          getGrenadeDetail(delta),
          ACCENT_PICKUP_GRENADE,
          delta,
          nowMs,
          'grenade',
        );
      }

      if (currSmokeGrenades > this.prevSmokeGrenades) {
        const delta = currSmokeGrenades - this.prevSmokeGrenades;
        this.emit(
          onEvent,
          'pickup',
          'smoke',
          'Smoke Grenade',
          getSmokeDetail(delta),
          ACCENT_PICKUP_SMOKE,
          delta,
          nowMs,
          'smoke',
        );
      }
    }

    // -----------------------------------------------------------------------
    // 3. Combat Micro-Medals (high-water ID dedup, zero Set/Map allocs)
    // -----------------------------------------------------------------------

    // 3a. HEADSHOT medal from new SplatEvents
    let sawGrenadeBurstHitThisTick = false;
    const splats = snapshot.splats;
    if (splats && splats.length > 0) {
      let maxSplatId = this.lastSplatId;
      for (let i = 0; i < splats.length; i++) {
        const sp = splats[i];
        if (sp.id <= this.lastSplatId) continue;
        if (sp.id > maxSplatId) maxSplatId = sp.id;
        if (sp.shooterId !== localPlayerId) continue;
        if (sp.hitPlayerId && sp.hitPlayerId !== localPlayerId) {
          if (sp.grenadeBurst) {
            sawGrenadeBurstHitThisTick = true;
          }
          if (sp.hitZone === 'head') {
            this.emit(
              onEvent,
              'medal',
              'headshot',
              'HEADSHOT',
              'Mask Tag',
              ACCENT_MEDAL_HEADSHOT,
              1,
              nowMs,
              'headshot',
            );
          }
        }
      }
      this.lastSplatId = maxSplatId;
    }

    // 3b. Shot counter for ONE-BALL medal (shotEvents primary, ammo-drop fallback)
    let newLocalShots = 0;
    const shotEvents = snapshot.shotEvents;
    const hasShotEvents = shotEvents !== undefined && shotEvents.length > 0;
    if (hasShotEvents) {
      let maxShotId = this.lastShotId;
      for (let i = 0; i < shotEvents.length; i++) {
        const sh = shotEvents[i];
        if (sh.id <= this.lastShotId) continue;
        if (sh.id > maxShotId) maxShotId = sh.id;
        if (sh.shooterId === localPlayerId) {
          newLocalShots++;
        }
      }
      this.lastShotId = maxShotId;
    } else if (
      curr.alive &&
      curr.marker === this.prevMarker &&
      curr.hopperMax === this.prevHopperMax &&
      curr.ammo < this.prevAmmo
    ) {
      newLocalShots = this.prevAmmo - curr.ammo;
    }
    if (newLocalShots > 0) {
      this.shotsSinceLastKill += newLocalShots;
    }

    // 3c. Scan new KillFeedEvents for grenade-cause & carrier-kill confirmation
    let newLocalKillFeedCount = 0;
    let sawMarkerKillFeed = false;
    let sawGrenadeKillFeed = false;
    let killFeedMatchedEnemyCarrier = false;

    const kills = snapshot.kills;
    if (kills && kills.length > 0) {
      let maxKillId = this.lastKillFeedId;
      for (let i = 0; i < kills.length; i++) {
        const kf = kills[i];
        if (kf.id <= this.lastKillFeedId) continue;
        if (kf.id > maxKillId) maxKillId = kf.id;
        if (kf.killerName === curr.name && kf.killerTeam === curr.team) {
          newLocalKillFeedCount++;
          if (kf.cause === 'grenade') {
            sawGrenadeKillFeed = true;
          } else {
            sawMarkerKillFeed = true;
          }
          if (this.prevEnemyCarrierCount > 0) {
            for (let c = 0; c < this.prevEnemyCarrierCount; c++) {
              if (this.prevEnemyCarrierNames[c] === kf.victimName) {
                killFeedMatchedEnemyCarrier = true;
                break;
              }
            }
          }
        }
      }
      this.lastKillFeedId = maxKillId;
    }

    // 3d. Evaluate kills -> ONE-BALL, DOUBLE TAG / TRIPLE TAG, enemy carrier FLAG SAVE
    const deltaKills = curr.kills - this.prevKills;
    if (deltaKills > 0) {
      const isGrenadeOnlyKill =
        (sawGrenadeKillFeed && !sawMarkerKillFeed) ||
        (newLocalKillFeedCount === 0 && sawGrenadeBurstHitThisTick);

      if (!isGrenadeOnlyKill && this.shotsSinceLastKill === 1) {
        this.emit(
          onEvent,
          'medal',
          'one_ball',
          'ONE-BALL',
          'Single-Shot Tag',
          ACCENT_MEDAL_ONE_BALL,
          1,
          nowMs,
          'one_ball',
        );
      }
      this.shotsSinceLastKill = 0;

      // Rolling 4500ms multi-tag window (pure scalar!)
      const withinWindow =
        this.multiTagCount > 0 && nowMs - this.lastKillTimeMs <= this.multiTagWindowMs;
      const prevMultiCount = withinWindow ? this.multiTagCount : 0;
      const nextMultiCount = prevMultiCount + deltaKills;
      this.multiTagCount = nextMultiCount;
      this.lastKillTimeMs = nowMs;

      if (nextMultiCount >= 3 && prevMultiCount < 3) {
        this.emit(
          onEvent,
          'medal',
          'triple_tag',
          'TRIPLE TAG',
          '3× Multi-Elim',
          ACCENT_MEDAL_TRIPLE_TAG,
          nextMultiCount,
          nowMs,
          'triple_tag',
        );
      } else if (nextMultiCount === 2 && prevMultiCount < 2) {
        this.emit(
          onEvent,
          'medal',
          'double_tag',
          'DOUBLE TAG',
          '2× Multi-Elim',
          ACCENT_MEDAL_DOUBLE_TAG,
          2,
          nowMs,
          'double_tag',
        );
      }
    }

    // 3e. FLAG SAVE (return counter increase, return announcement, or enemy flag carrier tagged)
    const currReturns = curr.returns ?? 0;
    const returnIncreased = currReturns > this.prevReturns;
    let taggedEnemyCarrier = false;

    if (deltaKills > 0 && this.prevEnemyCarrierCount > 0) {
      if (newLocalKillFeedCount > 0) {
        taggedEnemyCarrier = killFeedMatchedEnemyCarrier;
      } else {
        // Fallback when KillFeedEvent is absent on synthetic snapshots:
        // verify a previously tracked enemy carrier transitioned alive: true -> false
        const players = snapshot.players;
        for (let c = 0; c < this.prevEnemyCarrierCount && !taggedEnemyCarrier; c++) {
          const cid = this.prevEnemyCarrierIds[c];
          for (let p = 0; p < players.length; p++) {
            const pl = players[p];
            if (pl.id === cid) {
              if (!pl.alive) taggedEnemyCarrier = true;
              break;
            }
          }
        }
      }
    }

    if ((returnIncreased || annFlagSave || taggedEnemyCarrier) && !emittedFlagSave) {
      emittedFlagSave = true;
      this.emit(
        onEvent,
        'medal',
        'flag_save',
        'FLAG SAVE',
        taggedEnemyCarrier && !returnIncreased && !annFlagSave
          ? 'Carrier Tagged'
          : 'Flag Returned',
        ACCENT_MEDAL_FLAG_SAVE,
        returnIncreased ? currReturns - this.prevReturns : 1,
        nowMs,
        'flag_save',
      );
    }

    // 3f. FLAG CAPTURE (captures counter increase or capture announcement, deduped per tick)
    const captureIncreased = curr.captures > this.prevCaptures;
    if ((captureIncreased || annFlagCapture) && !emittedFlagCapture) {
      emittedFlagCapture = true;
      this.emit(
        onEvent,
        'medal',
        'flag_capture',
        'FLAG CAPTURE',
        'Score Secured',
        ACCENT_MEDAL_FLAG_CAPTURE,
        captureIncreased ? curr.captures - this.prevCaptures : 1,
        nowMs,
        'flag_capture',
      );
    }

    // -----------------------------------------------------------------------
    // 4. Commit updated scalar baseline (zero allocations)
    // -----------------------------------------------------------------------
    this.lastServerTimeMs = nowMs;
    this.lastRoundNumber = snapshot.roundNumber;
    this.lastRoundState = snapshot.roundState;
    this.prevAlive = curr.alive;
    this.prevIsSpectator = currIsSpec;
    this.prevMarker = curr.marker;
    this.prevBarrel = currBarrel;
    this.prevHopperMax = curr.hopperMax;
    this.prevAmmo = curr.ammo;
    this.prevCo2Size = currCo2Size;
    this.prevCo2Percent = curr.co2Percent;
    this.prevNoAir = Boolean(curr.noAir);
    this.prevCo2SwappingMs = curr.co2SwappingMs ?? 0;
    if (curr.co2Spares) {
      this.hasPrevCo2Spares = true;
      this.prevSpareG12 = curr.co2Spares.g12;
      this.prevSpareOz7 = curr.co2Spares.oz7;
      this.prevSpareOz12 = curr.co2Spares.oz12;
      this.prevSpareOz20 = curr.co2Spares.oz20;
    } else {
      this.hasPrevCo2Spares = false;
    }
    this.prevGrenades = currGrenades;
    this.prevSmokeGrenades = currSmokeGrenades;
    this.prevKills = curr.kills;
    this.prevCaptures = curr.captures;
    this.prevReturns = currReturns;

    if (hasCurrOwnedList) {
      this.hasPrevOwnedMask = true;
      this.prevOwnedMarkersMask = currOwnedMask;
    } else {
      this.hasPrevOwnedMask = false;
      this.prevOwnedMarkersMask = 0;
    }

    if (this.manualSwitchMarker !== null && nowMs > this.manualSwitchUntilMs) {
      this.clearManualSwitch();
    }

    this.captureEnemyCarriers(snapshot.players, curr.team);

    return this.poolCursor;
  }

  /**
   * Convenience wrapper returning a single pre-allocated reused array whose
   * `.length` is reset on every call (0 array/object allocations in steady state).
   */
  public step(
    snapshot: WorldSnapshot,
    localPlayerId: string | null,
  ): readonly Readonly<PickupDiffEvent>[] {
    this.stepOutput.length = 0;
    this.diff(snapshot, localPlayerId, this.collectStepEvent);
    return this.stepOutput;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private emit(
    onEvent: (event: Readonly<PickupDiffEvent>) => void,
    category: PickupDiffCategory,
    kind: PickupToastKind | CombatMedalKind,
    label: string,
    detail: string,
    accent: string,
    count: number,
    timestampMs: number,
    itemId: string,
  ): void {
    if (this.poolCursor >= EVENT_POOL_CAPACITY) return;
    const ev = this.eventPool[this.poolCursor++];
    ev.category = category;
    ev.kind = kind;
    ev.label = label;
    ev.detail = detail;
    ev.accent = accent;
    ev.count = count;
    ev.timestampMs = timestampMs;
    ev.itemId = itemId;
    onEvent(ev);
  }

  private clearManualSwitch(): void {
    this.manualSwitchMarker = null;
    this.manualSwitchUntilMs = -Infinity;
    this.manualSwitchPendingAnchor = false;
  }

  private seedBaseline(
    snapshot: WorldSnapshot,
    curr: ExtendedPlayerSnapshot,
    localPlayerId: string,
    currIsSpec: boolean,
    resetHighWaterIds: boolean,
  ): void {
    const nowMs = Number.isFinite(snapshot.serverTimeMs) ? snapshot.serverTimeMs : 0;

    this.seeded = true;
    this.lastLocalPlayerId = localPlayerId;
    this.lastRoomId = snapshot.roomId;
    this.lastMapName = snapshot.mapName;
    this.lastRoundNumber = snapshot.roundNumber;
    this.lastRoundState = snapshot.roundState;
    this.lastServerTimeMs = nowMs;

    this.prevAlive = curr.alive;
    this.prevIsSpectator = currIsSpec;
    this.prevMarker = curr.marker;
    this.prevBarrel = curr.barrel;
    this.prevHopperMax = curr.hopperMax;
    this.prevAmmo = curr.ammo;
    this.prevCo2Size = resolveCo2Size(curr);
    this.prevCo2Percent = curr.co2Percent;
    this.prevNoAir = Boolean(curr.noAir);
    this.prevCo2SwappingMs = curr.co2SwappingMs ?? 0;
    this.pendingAutoSwapFromSpares = false;

    if (curr.co2Spares) {
      this.hasPrevCo2Spares = true;
      this.prevSpareG12 = curr.co2Spares.g12;
      this.prevSpareOz7 = curr.co2Spares.oz7;
      this.prevSpareOz12 = curr.co2Spares.oz12;
      this.prevSpareOz20 = curr.co2Spares.oz20;
    } else {
      this.hasPrevCo2Spares = false;
      this.prevSpareG12 = 0;
      this.prevSpareOz7 = 0;
      this.prevSpareOz12 = 0;
      this.prevSpareOz20 = 0;
    }

    this.prevGrenades = curr.grenades ?? 0;
    this.prevSmokeGrenades = curr.smokeGrenades ?? 0;
    this.prevKills = curr.kills;
    this.prevCaptures = curr.captures;
    this.prevReturns = curr.returns ?? 0;

    const ownedList = curr.ownedMarkers ?? curr.inventory;
    if (ownedList !== undefined) {
      this.hasPrevOwnedMask = true;
      this.prevOwnedMarkersMask = computeOwnedMarkersMask(ownedList);
      this.seenMarkersMask = this.prevOwnedMarkersMask | (MARKER_BIT[curr.marker] ?? 0);
    } else {
      this.hasPrevOwnedMask = false;
      this.prevOwnedMarkersMask = 0;
      this.seenMarkersMask = MARKER_BIT[curr.marker] ?? 0;
    }

    this.clearManualSwitch();
    this.shotsSinceLastKill = 0;
    this.multiTagCount = 0;
    this.lastKillTimeMs = -Infinity;

    const snapMaxSplat = maxEventId(snapshot.splats);
    const snapMaxShot = maxEventId(snapshot.shotEvents);
    const snapMaxAnn = maxEventId(snapshot.announcements);
    const snapMaxKill = maxEventId(snapshot.kills);

    if (resetHighWaterIds) {
      this.lastSplatId = snapMaxSplat;
      this.lastShotId = snapMaxShot;
      this.lastAnnouncementId = snapMaxAnn;
      this.lastKillFeedId = snapMaxKill;
    } else {
      if (snapMaxSplat > this.lastSplatId) this.lastSplatId = snapMaxSplat;
      if (snapMaxShot > this.lastShotId) this.lastShotId = snapMaxShot;
      if (snapMaxAnn > this.lastAnnouncementId) this.lastAnnouncementId = snapMaxAnn;
      if (snapMaxKill > this.lastKillFeedId) this.lastKillFeedId = snapMaxKill;
    }

    this.captureEnemyCarriers(snapshot.players, curr.team);
  }

  private captureEnemyCarriers(players: readonly PlayerSnapshot[], localTeam: number): void {
    let count = 0;
    for (let i = 0; i < players.length && count < MAX_TRACKED_CARRIERS; i++) {
      const p = players[i];
      if (p.alive && p.team !== localTeam && p.carryingFlagId !== null) {
        this.prevEnemyCarrierIds[count] = p.id;
        this.prevEnemyCarrierNames[count] = p.name;
        count++;
      }
    }
    for (let i = count; i < this.prevEnemyCarrierCount; i++) {
      this.prevEnemyCarrierIds[i] = '';
      this.prevEnemyCarrierNames[i] = '';
    }
    this.prevEnemyCarrierCount = count;
  }
}
