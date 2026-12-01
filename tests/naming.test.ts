// Keeps file and folder names in kebab-case across `apps/*`, `libs/*`, `tests/` and `adhoc/`, as package names,
// commands and config folders already are. A built-in component's folder is its name, so this covers the
// tile IDs too. Vendored code keeps its upstream names.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const CODE = /\.(ts|tsx|js|mjs|cjs|css)$/;

const tracked = execFileSync('git', ['ls-files', '-z', 'apps', 'libs', 'tests', 'adhoc'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0')
  .filter((f) => f && !f.split('/').includes('vendor'));

describe('naming', () => {
  it('names code files in kebab-case', () => {
    const bad = tracked.filter((f) => CODE.test(f) && !KEBAB.test(path.basename(f).split('.')[0]));
    expect(bad).toEqual([]);
  });

  it('names folders in kebab-case', () => {
    const folders = new Set(tracked.flatMap((f) => f.split('/').slice(0, -1)));
    const bad = [...folders].filter((d) => !d.startsWith('.') && !KEBAB.test(d));
    expect(bad).toEqual([]);
  });
});
