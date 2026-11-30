// Vite: the dev server (npm run dev) and the production build (npm run build -> dist/).
import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// The app reads its settings from /config.json at startup (see src/config.ts),
// so ONE build runs everywhere. During `npm run dev`, /config.json is served
// from config/local.json. It is deliberately NOT part of the build: each
// environment provides its own (docker-compose mounts one; the staging deploy
// uploads one generated from Terraform outputs).
function localConfig(): Plugin {
  return {
    name: 'serve-local-config',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/config.json', (_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.setHeader('cache-control', 'no-store');
        res.end(readFileSync(new URL('./config/local.json', import.meta.url)));
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), localConfig()],
  build: {
    // Hashed file names under /assets/: CloudFront caches them for a year.
    assetsDir: 'assets',
    sourcemap: false, // don't publish the original source to every visitor
  },
  server: {
    port: 5173,
    strictPort: true,
    // Same origin as in production: the app calls /api, the dev server
    // forwards it to the local edge (Caddy in docker-compose, P1.8).
    proxy: { '/api': process.env.API_PROXY ?? 'http://localhost:8080' },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    restoreMocks: true,
  },
});
