// Bundles the window's page into dist-startfinder, beside what tsc compiled for the main process.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.resolve(here, '..', 'dist-startfinder', 'startfinder', 'renderer');
mkdirSync(out, { recursive: true });
await build({
  entryPoints: [path.join(here, 'renderer', 'renderer.ts')],
  outfile: path.join(out, 'renderer.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome130',
  sourcemap: true,
  logLevel: 'warning',
});
for (const file of ['index.html', 'style.css']) copyFileSync(path.join(here, 'renderer', file), path.join(out, file));
