import { SURF_TRANS33, SURF_TRANS66 } from '@dp3/bsp';
import { MARKER_PROFILES, type MarkerId } from '@dp3/sim';

export type FootstepSurface = 'snow' | 'grass' | 'metal' | 'wood' | 'asphalt' | 'sand' | 'default';
export type SplatSurface = 'default' | 'barrel' | 'brick' | 'dirt' | 'grass'
  | 'metal_thick' | 'metal_thin' | 'wood_plank' | 'wood_solid';

/**
 * Resolve once per BSP texinfo at map load, outside the frame loop. DP2
 * classifies by basename (qcommon/cmodel.c), then groups sounds in cl_tent.c.
 * Keep precedence for ambiguous names such as pbcup's snowy w_metal1.
 */
export function splatSurfaceForTexture(texture: string, surfaceFlags = 0): SplatSurface {
  const transparency = surfaceFlags & (SURF_TRANS33 | SURF_TRANS66);
  if (transparency === SURF_TRANS33 || transparency === SURF_TRANS66) return 'brick';
  const name = texture.slice(texture.lastIndexOf('/') + 1).toLowerCase();
  if (/snow|w_metal1/.test(name)) return 'dirt';
  if (/br[lt]|barrel|fuel|drum/.test(name)) return 'barrel';
  if (/^sew1_5$|concr|city5_3|cement/.test(name)) return 'default';
  if (/^(metal4_[678]|metal2|ut_rustedmetal1)$|tread|doorp1|green-door|acside|actop/.test(name)) return 'metal_thin';
  if (/met|jail|sew|grate|chain/.test(name)) return 'metal_thick';
  if (name === 'uwall1_3') return 'wood_solid';
  if (/door|azwall|_wood|box|woodfl|graywood|crate|^(wizwood1_[4-8]|wood1_3|woodp1_1|wood5b)$/.test(name)) {
    return 'wood_plank';
  }
  if (/arrow/.test(name)) return 'wood_solid';
  if (/_lt|glass|lit|light/.test(name)) return 'brick';
  if (/bark|logs|roof/.test(name)) return 'wood_solid';
  if (/bri[ck]|tile|wwall|city/.test(name)) return 'brick';
  if (/cliff|ground1_8|wgrnd1_08|rock|stone|marb/.test(name)) return 'default';
  if (/dung|ksplat|wood/.test(name)) return 'wood_solid';
  if (/grass1_8|grassp[23]|grave01_1|dirt/.test(name)) return 'dirt';
  if (/gras|ground|hay|jungle|swamp|wgrnd1_6/.test(name)) return 'grass';
  return name.includes('sand') && !name.includes('grave') ? 'dirt' : 'default';
}

export const MARKERS = Object.keys(MARKER_PROFILES) as MarkerId[];

function numbered(prefix: string, count: number, first = 1): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}${i + first}.wav`);
}

/** Only decoded alternatives participate. No strings, promises or retries on playback. */
class Variants {
  readonly ready: AudioBuffer[] = [];
  private last = -1;

  constructor(readonly paths: string[], readonly peakBoostLimit = 1) {}

  pick(): AudioBuffer | undefined {
    const n = this.ready.length;
    if (n < 2) {
      this.last = n - 1;
      return this.ready[0];
    }
    let index = Math.floor(Math.random() * (this.last < 0 ? n : n - 1));
    if (this.last >= 0 && index >= this.last) index++;
    this.last = index;
    return this.ready[index];
  }
}

const equipPaths: Record<MarkerId, string> = {
  autococker: 'guns/acock1_cock.wav',
  automag: 'guns/mag1_gasup.wav',
  carbine: 'guns/68carb1_cock.wav',
  pgp: 'guns/click.wav', // No PGP cock recording in the mounted catalog.
  spyder: 'guns/spyder1_cock.wav',
  vm68: 'guns/vm681_cock.wav',
  stingray: 'guns/sting1_cock.wav',
  trracer: 'guns/trrac1_cock.wav',
};

function steps(prefix: string): Variants {
  return new Variants(numbered('player/step' + prefix, 4, 0), 6);
}

function splats(material: string): Variants {
  return new Variants(numbered('splat/splat' + material, 2), 2);
}

// Some original effects (especially grensplat at -24 to -28 dBFS) need trim.
// Keep a ceiling on boost, preserve channel balance and never touch source files.
function liftQuietSample(buffer: AudioBuffer, limit: number): void {
  if (limit <= 1) return;
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
  }
  if (peak >= 0.8 || peak < 0.001) return;
  const gain = Math.min(limit, 0.8 / peak);
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) data[i] *= gain;
  }
}

export class SoundBank {
  readonly fire = {} as Record<MarkerId, Variants>;
  readonly equip = {} as Record<MarkerId, Variants>;
  readonly empty = {} as Record<MarkerId, Variants>;
  readonly impacts: Record<SplatSurface, Variants> = {
    default: splats(''), barrel: splats('_barrel'), brick: splats('_brick'),
    dirt: splats('_dirt'), grass: splats('_grass'), metal_thick: splats('_metal_thick'),
    metal_thin: splats('_metal_thin'), wood_plank: splats('_wood_plank'), wood_solid: splats('_wood_solid'),
  };
  readonly hits = new Variants(numbered('death/gothit', 15));
  readonly grenades = new Variants(numbered('splat/grensplat', 3), 24);
  readonly flags = {
    grab: new Variants(numbered('flag/flagget', 4)),
    capture: new Variants([...numbered('flag/flaghan', 7), 'flagpass.wav']),
    return: new Variants(['flag/flaghom1.wav']),
  };
  readonly pickups = {
    ammo: new Variants(numbered('paint/balpoor', 3), 2),
    co2: new Variants(numbered('co2/co2_', 3)),
    barrel: new Variants(['barrel/barrlchg.wav']),
    hopper: new Variants(['hopper/drophop.wav']),
    grenade: new Variants(['misc/pkup.wav'], 2),
  };
  readonly footsteps: Record<FootstepSurface, Variants> = {
    default: steps(''), snow: steps('_snow'), grass: steps('_grass'), metal: steps('_metal'),
    wood: steps('_wood_plank'), asphalt: steps('_asphalt'), sand: steps('_sand'),
  };
  readonly land = new Variants(['player/land1.wav']);
  readonly bounce = new Variants(['weapons/hgrenb1a.wav', 'weapons/hgrenb2a.wav']);
  private readonly mounted: Promise<boolean>;
  readonly warmed: Promise<void>;

  constructor(private readonly ctx: AudioContext) {
    for (const id of MARKERS) {
      const { fireSound, altFireSound, emptySound } = MARKER_PROFILES[id];
      this.fire[id] = new Variants(altFireSound ? [fireSound, altFireSound] : [fireSound]);
      this.equip[id] = new Variants([equipPaths[id]], 2);
      this.empty[id] = new Variants([emptySound]);
    }
    this.mounted = this.probe();
    this.warmed = this.prewarm();
  }

  private async decode(path: string): Promise<AudioBuffer | null> {
    try {
      const response = await fetch('/assets/pball/sound/' + path);
      if (!response.ok) return null;
      return await this.ctx.decodeAudioData(await response.arrayBuffer());
    } catch {
      // Missing, invalid and unmounted assets all leave the immediate synth in place.
      return null;
    }
  }

  private async load(group: Variants, index: number): Promise<boolean> {
    const buffer = await this.decode(group.paths[index]);
    if (!buffer) return false;
    liftQuietSample(buffer, group.peakBoostLimit);
    group.ready.push(buffer);
    return true;
  }

  private async probe(): Promise<boolean> {
    // One missing file cannot disable the bank. Standalone demos stop after two requests.
    return await this.load(this.fire.autococker, 0) || this.load(this.impacts.default, 0);
  }

  private async prewarm(): Promise<void> {
    if (!(await this.mounted)) return;

    const groups = [
      ...Object.values(this.fire), ...Object.values(this.impacts), this.grenades, this.hits,
      ...Object.values(this.flags), ...Object.values(this.pickups), ...Object.values(this.equip),
      this.bounce, this.land, ...Object.values(this.footsteps), ...Object.values(this.empty),
    ];
    // One of every cue before deep alternates. Bound network and decoder concurrency.
    const jobs: [Variants, number][] = [];
    const rounds = Math.max(...groups.map(g => g.paths.length));
    for (let i = 0; i < rounds; i++) {
      for (const group of groups) {
        if (i === 0 && (group === this.fire.autococker || group.ready.length)) continue;
        if (i < group.paths.length) jobs.push([group, i]);
      }
    }
    let next = 0;
    const worker = async () => {
      while (next < jobs.length) {
        const [group, index] = jobs[next++];
        await this.load(group, index);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
  }

  // Only request long environment recordings when the corresponding map is active.
  ambience(path: string): Promise<AudioBuffer | null> {
    return this.mounted.then(ok => ok ? this.decode(path) : null);
  }
}
