import { describe, expect, it, vi } from 'vitest';
import type { ProjectileSnapshot, ShotEvent } from '@dp3/sim';
import type { SoundEngine } from './soundEngine.js';
import { SnapshotBallistics } from './snapshotBallistics.js';

const fire = (id: number, shooterId = 'other'): ShotEvent => ({
  id, shooterId, marker: 'automag', origin: [32, -96, 64], dir: [1, 0, 0],
});
function paint(id: number, kind: ProjectileSnapshot['kind'] = 'ball', ownerId = 'other'): ProjectileSnapshot {
  return { id, kind, ownerId, team: 1, color: 'blue', origin: [32, -96, 64], velocity: [2560, 0, 0] };
}

function fixture() {
  const tracker = new SnapshotBallistics();
  const snap = {
    mapName: 'pbcup', roomId: 'room-1', tick: 8, roundNumber: 1,
    shotEvents: [] as ShotEvent[], projectiles: [] as ProjectileSnapshot[],
  };
  const output = { playMarkerShot: vi.fn(), playPaintSegment: vi.fn<SoundEngine['playPaintSegment']>(() => false) };
  const accept = (alive = true) => tracker.accept(snap, 'me', alive, output);
  return { snap, output, accept, tracker };
}

describe('authoritative audio snapshots', () => {
  it('plays the actual muzzle even with no surviving ball, skips self and rejects replays', () => {
    const { snap, output, accept } = fixture();
    snap.shotEvents.push(fire(1, 'me'), fire(2), fire(2));
    accept();
    expect(output.playMarkerShot).toHaveBeenCalledWith('automag', 0.26, { x: 1, y: 2, z: 3 }, 'muzzle');
    accept();
    snap.tick++;
    accept();
    expect(output.playMarkerShot).toHaveBeenCalledOnce();
    snap.tick++;
    snap.shotEvents = [];
    snap.projectiles = [paint(1), paint(2), paint(3, 'grenade'), paint(4, 'smoke')];
    accept();
    expect(output.playMarkerShot).toHaveBeenCalledOnce();
    expect(output.playPaintSegment).not.toHaveBeenCalled();
  });

  it('retains numeric positions through decoder mutation, ID collisions and reordering', () => {
    const { snap, output, accept } = fixture();
    const a = paint(7), b = paint(519);
    b.origin[0] = 128;
    snap.projectiles = [a, b, paint(9, 'ball', 'me'), paint(10, 'grenade'), paint(11, 'smoke')];
    accept();
    snap.tick++;
    snap.projectiles.reverse();
    a.origin[0] = 72;
    b.origin[0] = 168;
    // Copy at call time because the mixer consumes scratch vectors synchronously.
    const samples: unknown[] = [];
    output.playPaintSegment.mockImplementation((from, to, speed) => {
      samples.push([{ ...from }, { ...to }, speed]);
      return true;
    });
    accept();
    expect(samples).toEqual([
      [{ x: 4, y: 2, z: 3 }, { x: 5.25, y: 2, z: 3 }, 80],
      [{ x: 1, y: 2, z: 3 }, { x: 2.25, y: 2, z: 3 }, 80],
    ]);
    snap.tick++;
    accept();
    expect(samples).toHaveLength(2);
  });

  it('never connects across gaps, disappearance, death, map changes or room changes', () => {
    const { snap, output, accept } = fixture();
    snap.projectiles = [paint(3)];
    accept();
    snap.tick += 10;
    accept();
    snap.tick++;
    snap.projectiles = [];
    accept();
    snap.tick++;
    snap.projectiles = [paint(3)];
    accept();
    snap.tick++;
    accept(false);
    snap.tick++;
    accept();
    snap.tick++;
    snap.mapName = 'blitz';
    accept();
    snap.tick = 1;
    snap.roomId = 'room-2';
    accept();
    expect(output.playPaintSegment).not.toHaveBeenCalled();
    snap.tick++;
    accept();
    expect(output.playPaintSegment).toHaveBeenCalledOnce();
  });

  it('accepts uint32 shot rollover and a fresh sequence on reconnect', () => {
    const { snap, output, accept, tracker } = fixture();
    snap.shotEvents = [fire(0xffffffff), fire(0), fire(1)];
    accept();
    expect(output.playMarkerShot).toHaveBeenCalledTimes(3);
    tracker.reset();
    snap.tick = 0;
    snap.shotEvents = [fire(1)];
    accept();
    expect(output.playMarkerShot).toHaveBeenCalledTimes(4);
  });
});
