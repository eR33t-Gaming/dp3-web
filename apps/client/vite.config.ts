import { defineConfig } from 'vite';

const SERVER_TARGET = process.env.DP3_SERVER_URL ?? 'http://127.0.0.1:27950';

export default defineConfig({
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
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('/node_modules/three/')) {
            return 'vendor-three';
          }
          return undefined;
        },
      },
    },
  },
});
