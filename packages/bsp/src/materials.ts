import { BspLookConfig, BspMaterialDef } from './types.js';

/**
 * Parses Q2RTX / DP3-RTX `.mat` files (`pball/materials/pball.mat` and
 * `pball/maps/<map>.mat`) into material lookup records keyed by normalized
 * texture path (both with and without `textures/` prefix).
 */
export function parseMatFile(text: string): Record<string, BspMaterialDef> {
  const out: Record<string, BspMaterialDef> = {};
  let current: BspMaterialDef | null = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;

    if (line.endsWith(':')) {
      const rawKey = line.slice(0, -1).trim().replace(/\\/g, '/').toLowerCase();
      current = { key: rawKey };
      out[rawKey] = current;
      if (rawKey.startsWith('textures/')) {
        out[rawKey.slice('textures/'.length)] = current;
      }
      continue;
    }
    if (!current) continue;

    const parts = line.split(/\s+/);
    const k = parts[0].toLowerCase();
    const v = parts.slice(1).join(' ').replace(/^"|"$/g, '').replace(/\\/g, '/');

    switch (k) {
      case 'texture_base':
        current.textureBase = v;
        break;
      case 'texture_normals':
        current.textureNormals = v;
        break;
      case 'texture_height':
        current.textureHeight = v;
        break;
      case 'texture_emissive':
        current.textureEmissive = v;
        break;
      case 'original_width':
        current.originalWidth = Number(v);
        break;
      case 'original_height':
        current.originalHeight = Number(v);
        break;
      case 'bump_scale':
        current.bumpScale = Number(v);
        break;
      case 'metalness_factor':
        current.metalnessFactor = Number(v);
        break;
      case 'roughness_override':
        current.roughnessOverride = Number(v);
        break;
      case 'is_light':
        current.isLight = v === '1' || v === 'true';
        break;
    }
  }
  return out;
}

export function parseLookCfg(text: string): BspLookConfig {
  const look: BspLookConfig = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    const skyMatch = line.match(/^sky\s+"?([A-Za-z0-9_\-/]+)"?/i);
    if (skyMatch) look.sky = skyMatch[1];

    const expMatch = line.match(/^(?:set\s+)?tm_exposure_bias\s+"?(-?[\d.]+)"?/i);
    if (expMatch) look.exposure = Number(expMatch[1]);

    const sunElevMatch = line.match(/^(?:set\s+)?sun_elevation\s+"?(-?[\d.]+)"?/i);
    if (sunElevMatch) look.sunPitch = Number(sunElevMatch[1]);

    const sunAzMatch = line.match(/^(?:set\s+)?sun_azimuth\s+"?(-?[\d.]+)"?/i);
    if (sunAzMatch) look.sunYaw = Number(sunAzMatch[1]);
  }
  return look;
}
