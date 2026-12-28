// The page's front-end (Svelte 5), built into web/ itself (index.html, compat.html, assets/), next to the
// engine modules it loads at run time unbundled (main.ts, worker.ts, compat.ts, host/): web/serve.ts and
// deploy/build-site.sh serve that directory as it is.   cd web && npm install && npm run build
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({
  root: here,
  base: './',
  publicDir: false,
  plugins: [svelte()],
  build: {
    outDir: path.resolve(here, '..'),
    emptyOutDir: false,          // web/ holds the engine modules: write only index.html, compat.html, assets/
    assetsDir: 'assets',
    target: 'es2022',
    rollupOptions: { input: { index: path.join(here, 'index.html'), compat: path.join(here, 'compat.html') } },
  },
});
