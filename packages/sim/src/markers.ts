import type { Co2BottleSize, Co2SpareInventory } from './protocol.js';

export type MarkerId =
  | 'pgp'
  | 'trracer'
  | 'stingray'
  | 'vm68'
  | 'spyder'
  | 'carbine'
  | 'autococker'
  | 'automag';

export type BarrelId = 'none' | 'brass' | 'chrome' | 'steel';

export interface MarkerProfile {
  id: MarkerId;
  name: string;
  slotKey: number;
  fireIntervalMs: number;
  baseSpeed: number; // Q2 units/sec
  spreadRad: number;
  co2PerShot: number;
  hopperCapacity: number;
  recoilKick: number;
  fireSound: string;
  altFireSound?: string;
  emptySound: string;
  bodyColor: number;
  accentColor: number;
  pumpAction?: boolean;
}

export interface BarrelProfile {
  id: BarrelId;
  name: string;
  speedMult: number;
  gravityMult: number;
  curveMult: number;
  spreadMult: number;
  color: number;
  metalness: number;
  roughness: number;
}

/**
 * Authentic Digital Paint: Paintball 2 marker catalog.
 * Fire intervals & ROF-vs-velocity roles match DP2's marker oracle (`g_dp2_marker_core.c`)
 * with authentic pre-1.903 snappy velocities and ZERO initial crosshair spread.
 */
export const MARKER_PROFILES: Record<MarkerId, MarkerProfile> = {
  pgp: {
    id: 'pgp',
    name: 'PGP Pump',
    slotKey: 4,
    fireIntervalMs: 580,
    baseSpeed: 2720,
    spreadRad: 0,
    co2PerShot: 2,
    hopperCapacity: 15,
    recoilKick: 0.085,
    fireSound: 'guns/pgp1.wav',
    emptySound: 'guns/pgp1_empty.wav',
    bodyColor: 0xb8964c,
    accentColor: 0x2b2d30,
    pumpAction: true,
  },
  trracer: {
    id: 'trracer',
    name: 'Trracer',
    slotKey: 5,
    fireIntervalMs: 416,
    baseSpeed: 2680,
    spreadRad: 0,
    co2PerShot: 1.8,
    hopperCapacity: 100,
    recoilKick: 0.065,
    fireSound: 'guns/trrac1.wav',
    emptySound: 'guns/trrac1_empty.wav',
    bodyColor: 0x3a3f46,
    accentColor: 0x8b949e,
    pumpAction: true,
  },
  stingray: {
    id: 'stingray',
    name: 'Stingray',
    slotKey: 6,
    fireIntervalMs: 294,
    baseSpeed: 2520,
    spreadRad: 0,
    co2PerShot: 1.5,
    hopperCapacity: 150,
    recoilKick: 0.052,
    fireSound: 'guns/sting1.wav',
    emptySound: 'guns/sting1_empty.wav',
    bodyColor: 0x2c333b,
    accentColor: 0x58a6ff,
  },
  vm68: {
    id: 'vm68',
    name: 'VM-68',
    slotKey: 7,
    fireIntervalMs: 250,
    baseSpeed: 2460,
    spreadRad: 0,
    co2PerShot: 1.5,
    hopperCapacity: 200,
    recoilKick: 0.05,
    fireSound: 'guns/vm681.wav',
    emptySound: 'guns/vm681_empty.wav',
    bodyColor: 0x24292f,
    accentColor: 0x6e7681,
  },
  spyder: {
    id: 'spyder',
    name: 'Spyder SE',
    slotKey: 8,
    fireIntervalMs: 217,
    baseSpeed: 2420,
    spreadRad: 0,
    co2PerShot: 1.25,
    hopperCapacity: 200,
    recoilKick: 0.045,
    fireSound: 'guns/spyder1.wav',
    emptySound: 'guns/spyder1_empty.wav',
    bodyColor: 0x2f6a4f,
    accentColor: 0xd0d7de,
  },
  carbine: {
    id: 'carbine',
    name: '68 Carbine',
    slotKey: 3,
    fireIntervalMs: 196,
    baseSpeed: 2650,
    spreadRad: 0,
    co2PerShot: 1.2,
    hopperCapacity: 200,
    recoilKick: 0.042,
    fireSound: 'guns/68carb1.wav',
    emptySound: 'guns/68carb1_empty.wav',
    bodyColor: 0x1f2428,
    accentColor: 0x9aa4af,
  },
  autococker: {
    id: 'autococker',
    name: 'Autococker',
    slotKey: 1,
    fireIntervalMs: 185,
    baseSpeed: 2580,
    spreadRad: 0,
    co2PerShot: 1.0,
    hopperCapacity: 200,
    recoilKick: 0.038,
    fireSound: 'guns/acock1.wav',
    altFireSound: 'guns/acock2.wav',
    emptySound: 'guns/acock1_empty.wav',
    bodyColor: 0x222831,
    accentColor: 0xd4a93a,
  },
  automag: {
    id: 'automag',
    name: 'Automag',
    slotKey: 2,
    fireIntervalMs: 161,
    baseSpeed: 2250,
    spreadRad: 0,
    co2PerShot: 1.0,
    hopperCapacity: 200,
    recoilKick: 0.032,
    fireSound: 'guns/mag1.wav',
    altFireSound: 'guns/mag2.wav',
    emptySound: 'guns/mag1_empty.wav',
    bodyColor: 0x454d59,
    accentColor: 0x3fb950,
  },
};

export const BARREL_PROFILES: Record<BarrelId, BarrelProfile> = {
  none: { id: 'none', name: 'Stock', speedMult: 1.0, gravityMult: 1.0, curveMult: 1.0, spreadMult: 0, color: 0x3b4048, metalness: 0.55, roughness: 0.45 },
  brass: { id: 'brass', name: 'Brass', speedMult: 1.05, gravityMult: 0.95, curveMult: 0.68, spreadMult: 0, color: 0xc9a347, metalness: 0.85, roughness: 0.28 },
  chrome: { id: 'chrome', name: 'Chrome', speedMult: 1.11, gravityMult: 0.9, curveMult: 0.36, spreadMult: 0, color: 0xe2e8f0, metalness: 0.96, roughness: 0.12 },
  steel: { id: 'steel', name: 'Stainless', speedMult: 1.17, gravityMult: 0.85, curveMult: 0.18, spreadMult: 0, color: 0x9aa4b2, metalness: 0.92, roughness: 0.18 },
};

export const QUICK_SLOTS: MarkerId[] = ['autococker', 'automag', 'carbine', 'pgp'];

export const MAX_GRENADES = 2;

export const MARKER_RANK: Record<MarkerId, number> = {
  pgp: 0,
  trracer: 1,
  stingray: 2,
  vm68: 3,
  spyder: 4,
  carbine: 5,
  autococker: 6,
  automag: 7,
};

export const BARREL_RANK: Record<BarrelId, number> = {
  none: 0,
  brass: 1,
  chrome: 2,
  steel: 3,
};

export function normalizeMarkerId(raw: string | undefined, fallback: MarkerId = 'autococker'): MarkerId {
  if (!raw) return fallback;
  const k = raw.toLowerCase().replace(/^weapon_/, '').replace(/[^a-z0-9]/g, '');
  if (k === 'blaster' || k === 'pgp' || k === 'low') return 'pgp';
  if (k === 'trracer') return 'trracer';
  if (k === 'stingray' || k === 'small') return 'stingray';
  if (k === 'vm68') return 'vm68';
  if (k === 'spyder' || k === 'spyderse') return 'spyder';
  if (k === 'carbine' || k === '68carbine' || k === 'medium') return 'carbine';
  if (k === 'autococker' || k === 'cocker') return 'autococker';
  if (k === 'automag' || k === 'mag' || k === 'high') return 'automag';
  return fallback;
}

export function normalizeBarrelId(raw: string | undefined, fallback: BarrelId = 'chrome'): BarrelId {
  if (!raw) return fallback;
  const k = raw.toLowerCase().trim();
  if (k === 'brass' || k === 'chrome' || k === 'steel' || k === 'none') return k;
  if (k === 'stainless') return 'steel';
  return fallback;
}

export function normalizeAmmoAmount(raw: string | undefined): number {
  if (!raw) return 100;
  const k = raw.toLowerCase().trim();
  if (k === 'small' || k === '50') return 50;
  if (k === 'medium' || k === '100') return 100;
  if (k === '150') return 150;
  if (k === 'large' || k === '200') return 200;
  const n = Number(k);
  return Number.isFinite(n) && n > 0 ? Math.min(300, Math.round(n)) : 100;
}

export interface Co2BottleProfile {
  size: Co2BottleSize;
  label: string;
  capacity: number;
  rank: number;
  pickupSubtypes: readonly string[];
}

/**
 * Authentic Digital Paint: Paintball 2 CO2 bottle profiles (12g -> 7oz -> 12oz -> 20oz).
 */
export const CO2_BOTTLE_PROFILES: Readonly<Record<Co2BottleSize, Co2BottleProfile>> = Object.freeze({
  '12g': Object.freeze({
    size: '12g',
    label: '12g CO2',
    capacity: 25,
    rank: 1,
    pickupSubtypes: Object.freeze(['12g', 'small', 'low']),
  }),
  '7oz': Object.freeze({
    size: '7oz',
    label: '7oz CO2',
    capacity: 80,
    rank: 2,
    pickupSubtypes: Object.freeze(['7oz', '7']),
  }),
  '12oz': Object.freeze({
    size: '12oz',
    label: '12oz CO2',
    capacity: 140,
    rank: 3,
    pickupSubtypes: Object.freeze(['12oz', 'medium', '12']),
  }),
  '20oz': Object.freeze({
    size: '20oz',
    label: '20oz CO2',
    capacity: 220,
    rank: 4,
    pickupSubtypes: Object.freeze(['20oz', 'large', 'high', '20']),
  }),
});

export function normalizeCo2BottleSize(raw: string | undefined): Co2BottleSize {
  if (!raw) return '12oz';
  const k = raw
    .toLowerCase()
    .trim()
    .replace(/^(?:item_)?(?:pball)?co2_?/, '');
  if (!k) return '12oz';
  if (
    k === '12g' ||
    k === 'g12' ||
    k === '12gram' ||
    k === '12grams' ||
    k === 'small' ||
    k === 'low' ||
    k.includes('12g')
  ) {
    return '12g';
  }
  if (k === '7oz' || k === 'oz7' || k === '7' || k.includes('7oz')) {
    return '7oz';
  }
  if (k === '20oz' || k === 'oz20' || k === '20' || k === 'large' || k === 'high' || k.includes('20oz')) {
    return '20oz';
  }
  if (k === '12oz' || k === 'oz12' || k === '12' || k === 'medium' || k.includes('12oz')) {
    return '12oz';
  }
  const n = Number(k.replace(/[^0-9.]/g, ''));
  if (Number.isFinite(n) && n > 0) {
    if (n >= 20) return '20oz';
    if (n >= 12) return '12oz';
    if (n >= 7) return '7oz';
    return '12g';
  }
  return '12oz';
}

export function co2SizeToSpareKey(size: Co2BottleSize): keyof Co2SpareInventory {
  switch (size) {
    case '12g':
      return 'g12';
    case '7oz':
      return 'oz7';
    case '12oz':
      return 'oz12';
    case '20oz':
      return 'oz20';
  }
}

export function createDefaultCo2Spares(): Co2SpareInventory {
  return { g12: 1, oz7: 1, oz12: 0, oz20: 0 };
}

/**
 * Low-CO2 velocity droop multiplier:
 *  - >= 15% CO2: full 1.0x velocity
 *  - below 15%: smooth linear droop down to 0.82x at 0%
 */
export function computeLowCo2VelocityMult(co2Percent: number): number {
  if (!Number.isFinite(co2Percent) || co2Percent >= 15) return 1.0;
  if (co2Percent <= 0) return 0.82;
  return 0.82 + 0.18 * (co2Percent / 15);
}

export function normalizeCo2Capacity(raw: string | undefined): number {
  if (!raw) return 300;
  const k = raw.toLowerCase().trim();
  if (k === '12g' || k === 'small') return 150;
  if (k === '7oz') return 220;
  if (k === '12oz' || k === 'medium') return 300;
  if (k === '20oz' || k === 'large') return 450;
  const n = Number(k.replace(/[^0-9.]/g, ''));
  if (Number.isFinite(n) && n >= 20) return 450;
  return 300;
}

export function normalizeHopperCapacity(raw: string | undefined): number {
  if (!raw) return 200;
  const k = raw.toLowerCase().trim();
  if (k === 'small' || k === '100') return 100;
  if (k === 'medium' || k === '200') return 200;
  if (k === 'large' || k === '300') return 300;
  const n = Number(k);
  return Number.isFinite(n) && n >= 50 ? Math.min(400, Math.round(n)) : 200;
}
