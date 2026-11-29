import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const HOST_INDEX = path.resolve(ROOT, 'src/host/index.ts');
const HOST_DIR = path.resolve(ROOT, 'src/host');
const HOST_SHIM = path.resolve(ROOT, 'src/companion/hostShim.tsx');
const KIT_INDEX = path.resolve(ROOT, 'src/kit/index.ts');

/**
 * Redirects `omfv` AND any relative import resolving to `src/host` (`src/host/index.ts`) —
 * such as `src/kit/ChartFrame.tsx` and `src/kit/index.ts` — to `src/companion/hostShim.ts`.
 * This guarantees the phone bundle never pulls in Electron APIs, Shaka Player, or GridStack,
 * and every component + chart kit shares the exact same WebSocket-backed host store.
 */
function redirectHostToShim(): Plugin {
  return {
    name: 'omfv-companion-host-shim',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === 'omfv') return HOST_SHIM;
      if (source === 'omfv/kit') return KIT_INDEX;
      if (!importer || !source.startsWith('.')) return null;
      const cleanImporter = importer.split('?')[0];
      const resolved = path.resolve(path.dirname(cleanImporter), source);
      if (resolved === HOST_DIR || resolved === HOST_INDEX || resolved === path.resolve(ROOT, 'src/host/index')) {
        return HOST_SHIM;
      }
      return null;
    },
  };
}

export default defineConfig({
  base: './',
  publicDir: path.resolve(ROOT, 'src/companion/public'),
  plugins: [redirectHostToShim(), react(), tailwindcss()],
  resolve: {
    alias: [
      { find: /^omfv$/, replacement: HOST_SHIM },
      { find: /^omfv\/kit$/, replacement: KIT_INDEX },
    ],
  },
  build: {
    outDir: 'dist-companion',
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      input: path.resolve(ROOT, 'companion.html'),
    },
  },
});
