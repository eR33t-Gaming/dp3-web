import { BspCollider, buildBuiltinSpeedballMap, parseBsp } from '@dp3/bsp';
import { SurfaceIndex } from './surfaceIndex.js';
import type { AcousticGeometry } from './propagation.js';

// One job per worker. Use the same read-only route and browser HTTP cache as
// the visual loader. The main thread receives no raw BSP, textures or faces.
async function loadMap(name: string, entityOverlay?: string) {
  if (name === 'builtin_speedball') return buildBuiltinSpeedballMap();
  if (!/^[\w-]{1,96}$/.test(name)) throw new Error('Invalid audio map');
  const response = await fetch(`/assets/pball/maps/${name}.bsp`, { cache: 'force-cache' });
  if (!response.ok) throw new Error('No mounted map');
  // Use the exact entity data the visual client parsed, without a second request.
  return parseBsp(new Uint8Array(await response.arrayBuffer()), name, name === 'castle1' ? undefined : entityOverlay);
}

self.onmessage = async (ev: MessageEvent<string | { name: string; entityOverlay: string }>) => {
  try {
    const request = ev.data;
    const map = await (typeof request === 'string' ? loadMap(request) : loadMap(request.name, request.entityOverlay));
    const data: AcousticGeometry = {
      collider: new BspCollider(map),
      surfaces: new SurfaceIndex(map.faces),
    };
    const buffers = new Set<ArrayBuffer>();
    for (const table of [data.collider, data.surfaces]) {
      for (const view of Object.values(table)) {
        if (ArrayBuffer.isView(view) && view.buffer instanceof ArrayBuffer) buffers.add(view.buffer);
      }
    }
    self.postMessage(data, { transfer: Array.from(buffers) });
  } catch {
    self.postMessage(null);
  }
};
