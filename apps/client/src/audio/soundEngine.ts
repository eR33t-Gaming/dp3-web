import type { MarkerId, WorldSnapshot } from '@dp3/sim';
import { SnapshotBallistics } from './snapshotBallistics.js';
import { Ballistics } from './ballistics.js';
import { Propagation, type AcousticPath } from './propagation.js';
import { MapAmbience } from './ambience.js';
import { Mixer, audioUnits } from './dspChain.js';
import { buildFoley } from './foleySynth.js';
import { SoundBank, type FootstepSurface, type SplatSurface } from './soundBank.js';

export { splatSurfaceForTexture } from './soundBank.js';
export type { FootstepSurface, SplatSurface } from './soundBank.js';

/**
 * Accepts a Three.js Vector3, plain `{ x, y, z }` object, or `[x, y, z]` tuple
 * in Three.js right-handed Y-up meter coordinates (`q2ToThree`: x/32, z/32, -y/32)
 * with zero heap allocations on the 180Hz-360Hz frame loop.
 */
export type AudioVec3 =
  | { readonly x: number; readonly y: number; readonly z: number }
  | readonly [number, number, number];

export type PickupSoundKind = 'marker' | 'barrel' | 'ammo' | 'co2' | 'hopper' | 'grenade';
export type FlagCueKind = 'grab' | 'capture' | 'return';

// Standalone variety when neither map geometry nor a material hint is available.
const WALL_VARIETY: readonly SplatSurface[] = [
  'default', 'brick', 'default', 'wood_plank', 'dirt', 'default',
  'metal_thick', 'grass', 'default', 'wood_solid', 'barrel', 'metal_thin',
];

function vecX(v: AudioVec3): number { return 'x' in v ? v.x : v[0]; }
function vecY(v: AudioVec3): number { return 'y' in v ? v.y : v[1]; }
function vecZ(v: AudioVec3): number { return 'z' in v ? v.z : v[2]; }

interface Playback {
  ctx: AudioContext;
  mixer: Mixer;
  bank: SoundBank;
  foley: ReturnType<typeof buildFoley>;
  ambience: MapAmbience;
}

export class SoundEngine {
  private audio?: Playback;
  private readonly field = new Propagation();
  private readonly balls = new Ballistics();
  private readonly snapshots = new SnapshotBallistics();
  private masterVolume = 1;
  private mapName = '';
  private equipped: MarkerId = 'autococker';

  // Cached listener pose in Three.js meters (right-handed Y-up == Web Audio space)
  private listenerReady = false;
  private lx = 0;
  private ly = 0;
  private lz = 0;
  private fx = 0;
  private fy = 0;
  private fz = -1;
  private ux = 0;
  private uy = 1;
  private uz = 0;

  private lastWallSplatMs = -Infinity;
  private lastHitConfirmMs = -Infinity;
  private lastSpatialShotMs = -Infinity;
  private lastEquipMs = -Infinity;
  private lastEmptyMs = -Infinity;
  private lastFlybyMs = -Infinity;

  unlock(): void {
    if (!this.audio) {
      const AC = window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      const ctx = new AC();
      const bank = new SoundBank(ctx);
      const mixer = new Mixer(ctx, this.masterVolume);
      const ambience = new MapAmbience(ctx, bank, mixer.background);
      this.audio = { ctx, mixer, bank, ambience, foley: buildFoley(ctx) };
      if (this.listenerReady) this.applyListenerToContext(ctx);
      if (this.mapName) ambience.set(this.mapName);
    }
    const ctx = this.audio.ctx;
    if (ctx.state === 'suspended') void ctx.resume();
  }

  private get running(): Playback | undefined {
    return this.audio?.ctx.state === 'running' ? this.audio : undefined;
  }

  setMasterVolume(volume: number): void {
    this.masterVolume = Number.isFinite(volume) ? Math.max(0, Math.min(1.5, volume)) : 1;
    const audio = this.audio;
    if (audio) audio.mixer.master.gain.setTargetAtTime(this.masterVolume, audio.ctx.currentTime, 0.015);
  }

  getMasterVolume(): number {
    return this.masterVolume;
  }

  getVoiceOutput(): GainNode | undefined {
    return this.running?.mixer.master;
  }

  /** A settings preview may start while unlock() is resuming the context. */
  getAnnouncerOutput(): GainNode | undefined {
    return this.audio?.mixer.master;
  }

  /**
   * Syncs Web Audio 3D listener pose to the player's camera in Three.js meters.
   * Safe to call every frame at 180Hz-360Hz (zero heap allocations, dirty-checked).
   */
  updateListener(posThree: AudioVec3, fwdThree: AudioVec3, upThree?: AudioVec3): void {
    const px = vecX(posThree);
    const py = vecY(posThree);
    const pz = vecZ(posThree);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) return;

    let dfx = vecX(fwdThree);
    let dfy = vecY(fwdThree);
    let dfz = vecZ(fwdThree);
    const fLen = Math.sqrt(dfx * dfx + dfy * dfy + dfz * dfz);
    if (fLen > 1e-5 && Number.isFinite(fLen)) {
      dfx /= fLen;
      dfy /= fLen;
      dfz /= fLen;
    } else {
      dfx = 0;
      dfy = 0;
      dfz = -1;
    }

    let dux = 0;
    let duy = 1;
    let duz = 0;
    if (upThree) {
      dux = vecX(upThree);
      duy = vecY(upThree);
      duz = vecZ(upThree);
      const uLen = Math.sqrt(dux * dux + duy * duy + duz * duz);
      if (uLen > 1e-5 && Number.isFinite(uLen)) {
        dux /= uLen;
        duy /= uLen;
        duz /= uLen;
      } else {
        dux = 0;
        duy = 1;
        duz = 0;
      }
    }

    // Translation is much more frequent than changes to camera up. Avoid
    // resending all nine AudioParams just because the player took a step.
    const moved = !this.listenerReady || Math.abs(px - this.lx) >= 1e-3 ||
      Math.abs(py - this.ly) >= 1e-3 || Math.abs(pz - this.lz) >= 1e-3;
    const turned = !this.listenerReady || Math.abs(dfx - this.fx) >= 1e-3 ||
      Math.abs(dfy - this.fy) >= 1e-3 || Math.abs(dfz - this.fz) >= 1e-3;
    const tilted = !this.listenerReady || Math.abs(dux - this.ux) >= 1e-3 ||
      Math.abs(duy - this.uy) >= 1e-3 || Math.abs(duz - this.uz) >= 1e-3;
    if (!moved && !turned && !tilted) return;

    if (moved) {
      this.lx = px;
      this.ly = py;
      this.lz = pz;
    }
    if (turned) {
      this.fx = dfx;
      this.fy = dfy;
      this.fz = dfz;
    }
    if (tilted) {
      this.ux = dux;
      this.uy = duy;
      this.uz = duz;
    }
    this.listenerReady = true;
    if (this.audio) this.applyListenerToContext(this.audio.ctx, moved, turned, tilted);
  }

  private applyListenerToContext(ctx: AudioContext, moved = true, turned = true, tilted = true): void {
    const listener = ctx.listener;
    if (listener.positionX) {
      if (moved) {
        listener.positionX.value = audioUnits(this.lx);
        listener.positionY.value = audioUnits(this.ly);
        listener.positionZ.value = audioUnits(this.lz);
      }
      if (turned) {
        listener.forwardX.value = audioUnits(this.fx);
        listener.forwardY.value = audioUnits(this.fy);
        listener.forwardZ.value = audioUnits(this.fz);
      }
      if (tilted) {
        listener.upX.value = audioUnits(this.ux);
        listener.upY.value = audioUnits(this.uy);
        listener.upZ.value = audioUnits(this.uz);
      }
    } else {
      // Legacy WebKit.
      if (moved) listener.setPosition(audioUnits(this.lx), audioUnits(this.ly), audioUnits(this.lz));
      if (turned || tilted) {
        listener.setOrientation(audioUnits(this.fx), audioUnits(this.fy), audioUnits(this.fz),
          audioUnits(this.ux), audioUnits(this.uy), audioUnits(this.uz));
      }
    }
  }

  private distance(pos: AudioVec3, fallback = 8): number {
    const dx = vecX(pos) - this.lx;
    const dy = vecY(pos) - this.ly;
    const dz = vecZ(pos) - this.lz;
    const squared = dx * dx + dy * dy + dz * dz;
    if (!Number.isFinite(squared)) return Infinity;
    return this.listenerReady ? Math.sqrt(squared) : fallback;
  }

  private path(pos: AudioVec3 | undefined, distance: number, reflect = false): AcousticPath | undefined {
    if (!this.listenerReady) return;
    return this.field.sample(this.lx, this.ly, this.lz,
      pos ? vecX(pos) : this.lx, pos ? vecY(pos) : this.ly, pos ? vecZ(pos) : this.lz,
      distance, reflect && this.audio!.mixer.active < 9, performance.now());
  }

  /** Local fire is immediate. For true remote muzzle events pass 'muzzle'
   * to bypass the legacy first-projectile grenade filter. */
  playMarkerShot(marker: MarkerId, gainLevel = 0.36, posThree?: AudioVec3,
                 origin: 'projectile' | 'muzzle' = 'projectile'): void {
    const a = this.running;
    if (!a || !Number.isFinite(gainLevel) || gainLevel <= 0) return;
    const distance = posThree ? this.distance(posThree) : 0;
    if (posThree) {
      if (distance > 56) return;
      const now = performance.now();
      const x = vecX(posThree), y = vecY(posThree), z = vecZ(posThree);
      if (origin === 'projectile' && this.balls.isFragment(x, y, z, now)) return;
      this.balls.launch(x, y, z, now);
      if (distance > 4 && a.mixer.active > 12 && now - this.lastSpatialShotMs < 14) return;
      this.lastSpatialShotMs = now;
    } else {
      this.equipped = marker;
    }
    const shot = a.bank.fire[marker].pick() ?? a.foley.shots[marker];
    const level = posThree ? Math.min(0.65, gainLevel * 1.25) : Math.min(1.5, gainLevel);
    const layer = distance > 22 ? undefined : marker === 'autococker' ? a.foley.block : a.foley.valve;
    a.mixer.world('marker', shot, level * (0.97 + Math.random() * 0.06), 0.96 + Math.random() * 0.08,
      posThree, distance, 4, layer, this.path(posThree, distance, true));
  }

  playSplat(isPlayerHit: boolean, distanceMeters: number, posThree?: AudioVec3, surface?: SplatSurface): void {
    const a = this.running;
    if (!a) return;
    const distance = posThree ? this.distance(posThree, distanceMeters) : distanceMeters;
    if (!Number.isFinite(distance) || distance < 0 || distance > (posThree ? 40 : 34)) return;
    const now = performance.now();
    if (!isPlayerHit) {
      if (now - this.lastWallSplatMs < 22) return;
      this.lastWallSplatMs = now;
    }

    // Positional rolloff belongs only to the panner. Legacy 2D callers still
    // get distance-dependent level and air absorption.
    const level = posThree ? (isPlayerHit ? 0.36 : 0.34)
      : Math.max(0.04, 1 - distance / 34) * (isPlayerHit ? 0.34 : 0.27);
    const path = this.path(posThree, distance);
    if (isPlayerHit) {
      const hit = a.bank.hits.pick();
      a.mixer.world('hit', hit ?? a.foley.splat, level, 0.98 + Math.random() * 0.04,
        posThree, distance, 3, hit ? a.foley.splat : undefined, path);
      return;
    }
    const material = surface ?? (posThree && this.field.surface(vecX(posThree), vecY(posThree), vecZ(posThree)))
      ?? WALL_VARIETY[Math.floor(Math.random() * WALL_VARIETY.length)];
    const impact = a.bank.impacts[material].pick();
    const paint = impact ?? a.bank.impacts.default.pick() ?? a.foley.splat;
    a.mixer.world('impact', paint, level, 0.94 + Math.random() * 0.12, posThree, distance, 3,
      impact ? undefined : a.foley.materials[material], path);
  }

  playHitConfirm(isElimination = true): void {
    const a = this.running;
    if (!a) return;
    const now = performance.now();
    if (now - this.lastHitConfirmMs < 35) return;
    this.lastHitConfirmMs = now;
    a.mixer.cue('confirm', isElimination ? a.foley.elimination : a.foley.tag, 0.31);
  }

  playPickup(kind: PickupSoundKind = 'marker', marker?: MarkerId): void {
    if (kind === 'marker') {
      this.playMarkerEquip(marker ?? this.equipped);
      return;
    }
    const a = this.running;
    if (!a) return;
    const level = kind === 'ammo' ? 0.49 : kind === 'co2' ? 0.31 : 0.36;
    a.mixer.cue('equipment', a.bank.pickups[kind].pick() ?? a.foley.pickups[kind], level);
  }

  playFlagCue(kind: FlagCueKind = 'capture'): void {
    const a = this.running;
    if (a) a.mixer.cue('flag', a.bank.flags[kind].pick() ?? a.foley.flags[kind], 0.36);
  }

  playGrenadePop(posThree?: AudioVec3): void {
    const a = this.running;
    if (!a) return;
    const d = posThree ? this.distance(posThree) : 0;
    if (d > 68) return;
    if (posThree) this.balls.burst(vecX(posThree), vecY(posThree), vecZ(posThree), performance.now());
    a.mixer.world('grenade', a.bank.grenades.pick() ?? a.foley.grenade, posThree ? 0.68 : 0.57,
      0.96 + Math.random() * 0.08, posThree, d, 6, a.foley.rupture, this.path(posThree, d, true));
  }

  playFootstep(surface: FootstepSurface, crouchSlide = false, posThree?: AudioVec3): void {
    const a = this.running;
    if (!a) return;
    const d = posThree ? this.distance(posThree) : 0;
    if (d > 22) return;
    const step = a.bank.footsteps[surface].pick();
    const layer = crouchSlide ? a.foley.scuff : step ? undefined
      : surface === 'metal' ? a.foley.materials.metal_thick
      : surface === 'wood' ? a.foley.materials.wood_plank : undefined;
    a.mixer.world('step', step ?? a.foley.step, crouchSlide ? 0.13 : 0.23,
      (crouchSlide ? 0.76 : 0.94) + Math.random() * 0.1, posThree, d, 2.5, layer, posThree ? this.path(posThree, d) : undefined);
  }

  /** Vertical impact velocity in meters/second, either sign. */
  playLanding(impactSpeed: number): void {
    const a = this.running;
    if (!a || !Number.isFinite(impactSpeed)) return;
    const speed = Math.abs(impactSpeed);
    if (speed < 1) return;
    const strength = Math.min(1, speed / 12);
    a.mixer.world('landing', a.bank.land.pick() ?? a.foley.land, 0.11 + strength * 0.35, 1.08 - strength * 0.21);
  }

  playMarkerEquip(marker: MarkerId): void {
    // A marker change and its pickup announcement can arrive in the same snapshot.
    const now = performance.now();
    if (this.equipped === marker && now - this.lastEquipMs < 90) return;
    this.equipped = marker;
    const a = this.running;
    if (!a) return;
    this.lastEquipMs = now;
    const equip = a.bank.equip[marker].pick();
    a.mixer.cue('equipment', equip ?? (marker === 'automag' ? a.foley.pickups.co2 : a.foley.equip),
      equip ? 0.55 : 0.36, 0.98 + Math.random() * 0.04);
  }

  playEmptyClick(marker: MarkerId): void {
    const a = this.running;
    if (!a) return;
    const now = performance.now();
    if (now - this.lastEmptyMs < 95) return;
    this.lastEmptyMs = now;
    a.mixer.cue('equipment', a.bank.empty[marker].pick() ?? a.foley.click, 0.26, 0.97 + Math.random() * 0.06);
  }

  playGrenadeBounce(posThree?: AudioVec3): void {
    const a = this.running;
    if (!a) return;
    const d = posThree ? this.distance(posThree) : 0;
    if (d > 28) return;
    a.mixer.world('impact', a.bank.bounce.pick() ?? a.foley.bounce, 0.23, 0.93 + Math.random() * 0.14,
      posThree, d, 3, undefined, this.path(posThree, d));
  }

  /** Safe before unlock. An empty name or an unmapped level fades the bed out. */
  setMapAmbience(mapName: string, entityOverlay?: string): void {
    if (mapName === this.mapName) return;
    this.mapName = mapName;
    this.balls.reset();
    this.snapshots.reset();
    this.lastSpatialShotMs = this.lastWallSplatMs = this.lastFlybyMs = -Infinity;
    this.field.setMap(mapName, entityOverlay);
    this.audio?.mixer.resetWorld();
    this.audio?.ambience.set(mapName);
  }

  /** Call once on each accepted network snapshot, before its buffers are reused. */
  playBallistics(snap: WorldSnapshot, localPlayerId: string | null, alive: boolean): void {
    if (this.running) this.snapshots.accept(snap, localPlayerId, alive, this);
  }

  /** Compatibility hook for a single position at entry or closest approach. */
  playPaintFlyby(posThree: AudioVec3, speedMps = 80): void {
    const a = this.running;
    if (!a || !Number.isFinite(speedMps) || speedMps <= 0 || this.distance(posThree, 1) > 4) return;
    const now = performance.now();
    if (now - this.lastFlybyMs < 65) return;
    const x = vecX(posThree), y = vecY(posThree), z = vecZ(posThree);
    if (this.balls.near(this.lx, this.ly, this.lz, x, y, z, speedMps, now)) {
      this.emitPass(a, now, speedMps, posThree);
    }
  }

  /** Preferred when consecutive positions are available. Call instead of
   * playPaintFlyby. Returns true on a pass through the closest-approach plane. */
  playPaintSegment(fromThree: AudioVec3, toThree: AudioVec3, speedMps = 80): boolean {
    const a = this.running;
    if (!a || !this.listenerReady || !Number.isFinite(speedMps) || speedMps <= 0) return false;
    if (!this.balls.pass.sweep(this.lx, this.ly, this.lz, vecX(fromThree), vecY(fromThree), vecZ(fromThree),
      vecX(toThree), vecY(toThree), vecZ(toThree), speedMps)) return false;
    // Both endpoints have already arrived. Only the legacy forecast needs a delay.
    this.balls.pass.delay = 0;
    const now = performance.now();
    if (now - this.lastFlybyMs >= 65) this.emitPass(a, now, speedMps, fromThree);
    return true;
  }

  private emitPass(a: Playback, now: number, speed: number, from: AudioVec3): void {
    const pass = this.balls.pass;
    const path = this.path(pass, pass.distance);
    if (path?.blocked || !this.field.clearFlight(vecX(from), vecY(from), vecZ(from), pass.x, pass.y, pass.z)) return;
    this.lastFlybyMs = now;
    const ratio = Math.max(0.6, Math.min(1.4, speed / 80));
    a.mixer.world('pass', a.foley.flyby, 0.19 * ratio, pass.rate, pass, pass.distance, 1.2, undefined, path, pass);
  }
}
