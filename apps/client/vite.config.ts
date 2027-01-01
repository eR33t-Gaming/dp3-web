import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

const SERVER_TARGET = process.env.DP3_SERVER_URL ?? 'http://127.0.0.1:27950';

// The public listening page shares the real case, call bank and HUD. Keep
// these leaf modules independent of the renderer and the game simulation.
const MEDAL_MODULES = new Set([
  '/src/audio/medalAnnouncer.ts',
  '/src/core/medalBook.ts',
  '/src/ui/medalArt.ts',
  '/src/ui/medalCase.ts',
  '/src/ui/combatFeedbackHud.ts',
]);

const STATIC_REPLAY_MODULES = new Set([
  '/src/replay/demoFormat.ts',
  '/src/replay/demoRecorder.ts',
  '/src/replay/killcamController.ts',
]);

const WORKER_MODULES = new Set([
  '/src/audio/acousticWorker.ts',
  '/src/render/textureWorker.ts',
]);

const RENDER_WORLD_MODULES = new Set([
  '/src/render/engine.ts',
  '/src/render/bspMesh.ts',
  '/src/render/textures.ts',
  '/src/render/worldMaterials.ts',
  '/src/render/paintVfx.ts',
  '/src/render/walDecoder.ts',
  '/src/visuals/lookPacks.ts',
  '/src/visuals/colorGrading.ts',
  '/src/visuals/bspDecalClipper.ts',
]);

const MODEL_RIG_MODULES = new Set([
  '/src/render/iqmLoader.ts',
  '/src/render/md3Loader.ts',
  '/src/render/characterRig.ts',
  '/src/render/athleteStance.ts',
  '/src/render/athleteKit.ts',
  '/src/render/fieldForms.ts',
  '/src/render/armory/gripFrames.ts',
  '/src/render/armory/fieldMarker.ts',
  '/src/render/athleteGait.ts',
  '/src/render/models.ts',
  '/src/render/armory/gunsmithMaterials.ts',
  '/src/render/armory/heroMarkers.ts',
  '/src/render/armory/viewmodelSprings.ts',
  '/src/visuals/liveHopper.ts',
  '/src/visuals/teamPalette.ts',
]);

function extractClientSrcSuffix(normalizedPath: string): string | null {
  const idx = normalizedPath.lastIndexOf('/src/');
  return idx >= 0 ? normalizedPath.slice(idx) : null;
}

/**
 * Deterministic, strictly acyclic Rollup `manualChunks` router for `@dp3/client`.
 *
 * Layer topology (0 circular chunk dependencies):
 * - Layer 0 (vendor/shared): `vendor-three` (strict Three.js singleton), `dp3-bsp`, `dp3-sim` (includes static replay/killcam primitives)
 * - Layer 1 (independent subsystems): `dp3-audio`, `dp3-console`, `dp3-ui`
 * - Layer 2 (stratified rendering): `dp3-render-world` <- `dp3-models` <- `dp3-visuals`
 * - Layer 3 (lazy on-demand, NEVER modulepreloaded on boot): `replay`, `practice`, `armoryBench`, `matchHeatmapCard`
 * - Workers (`acousticWorker.ts`, `textureWorker.ts`) & static entry modules (`main.ts`, `clientNet.ts`) return `undefined`.
 */
export function resolveManualChunk(id: string): string | undefined {
  if (!id || typeof id !== 'string') return undefined;
  const normalized = id.replace(/\\/g, '/');

  // Never hijack explicit Vite worker/asset query imports
  if (/[?&](?:worker|sharedworker|url|raw)\b/i.test(normalized)) {
    return undefined;
  }

  const clean = normalized.split('?')[0];
  // Styling shared with the profile must not preload the game and renderer via dp3-ui.
  if (clean.endsWith('.css')) return undefined;

  // Strict Three.js singleton invariant (all of three/webgpu, three/tsl, three/addons in ONE chunk)
  if (clean.includes('/node_modules/three/')) {
    return 'vendor-three';
  }

  if (clean.endsWith('/packages/sim/src/medals.ts') || MEDAL_MODULES.has(extractClientSrcSuffix(clean) ?? '')) {
    return 'field-medals';
  }

  // Shared acyclic monorepo packages (dp3-sim -> dp3-bsp)
  if (clean.includes('/packages/bsp/')) {
    return 'dp3-bsp';
  }
  if (clean.includes('/packages/sim/')) {
    return 'dp3-sim';
  }

  const srcSuffix = extractClientSrcSuffix(clean);
  if (!srcSuffix) {
    return undefined;
  }

  // Preserve standalone Vite worker bundles
  if (WORKER_MODULES.has(srcSuffix)) {
    return undefined;
  }

  // Lazy on-demand subsystems (checked before parent folder rules so they stay strictly lazy)
  if (srcSuffix === '/src/ui/matchHeatmapCard.ts') {
    return 'matchHeatmapCard';
  }
  if (srcSuffix === '/src/render/armory/armoryBench.ts') {
    return 'armoryBench';
  }
  if (srcSuffix.startsWith('/src/practice/') || srcSuffix === '/src/visuals/practiceVfx.ts') {
    return 'practice';
  }
  if (srcSuffix.startsWith('/src/replay/')) {
    // Route statically imported replay/killcam primitives into `dp3-sim` (NOT `undefined` and NOT `replay`)
    // so Rollup never hoists them into the lazy `replay` chunk and `dist/index.html` has zero `replay` preload!
    if (STATIC_REPLAY_MODULES.has(srcSuffix)) {
      return 'dp3-sim';
    }
    return 'replay';
  }

  // Independent non-circular client subsystems
  if (srcSuffix.startsWith('/src/audio/') || srcSuffix.startsWith('/src/ambient/')) {
    return 'dp3-audio';
  }
  if (srcSuffix.startsWith('/src/console/')) {
    return 'dp3-console';
  }
  if (srcSuffix.startsWith('/src/ui/')) {
    return 'dp3-ui';
  }

  // Stratified rendering layers: dp3-render-world <- dp3-models <- dp3-visuals
  if (srcSuffix.startsWith('/src/visuals/wave2/') || RENDER_WORLD_MODULES.has(srcSuffix)) {
    return 'dp3-render-world';
  }
  if (MODEL_RIG_MODULES.has(srcSuffix)) {
    return 'dp3-models';
  }
  if (srcSuffix.startsWith('/src/visuals/')) {
    return 'dp3-visuals';
  }

  return undefined;
}

export default defineConfig({
  plugins: [{
    name: 'dp3-medal-case',
    transformIndexHtml(html) {
      if (!html.includes('<!-- MEDAL_CASE -->')) return;
      const lobby = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
      const dialog = lobby.match(/<dialog id="medal-case"[\s\S]*?<\/dialog>/)?.[0];
      if (!dialog) throw new Error('Missing medal case in game lobby');
      return html.replace('<!-- MEDAL_CASE -->', dialog);
    },
  }],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: SERVER_TARGET,
        changeOrigin: true,
      },
      '/assets/pball': {
        target: SERVER_TARGET,
        changeOrigin: true,
      },
      '/ws': {
        target: SERVER_TARGET.replace(/^http/, 'ws'),
        ws: true,
      },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      input: { index: 'index.html', medals: 'medals/index.html' },
      output: {
        manualChunks(id) {
          return resolveManualChunk(id);
        },
      },
    },
  },
});
