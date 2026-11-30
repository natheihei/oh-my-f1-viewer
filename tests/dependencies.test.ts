// Closes npm workspaces' phantom-dependency gap: verifies that every workspace under `apps/*` and
// `libs/*` only imports bare packages declared in its own `package.json`, and that unbundled
// production runtime code (`libs/*/src`, `apps/desktop/electron`, CLI apps) never imports from
// `devDependencies`.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'dist-electron', 'dist-types', 'out', 'release', 'curated', 'examples']);

interface PkgJson {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function workspaceDirs(): string[] {
  const dirs: string[] = [];
  for (const group of ['apps', 'libs']) {
    const base = path.join(ROOT, group);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base)) {
      const dir = path.join(base, entry);
      if (statSync(dir).isDirectory() && existsSync(path.join(dir, 'package.json'))) {
        dirs.push(dir);
      }
    }
  }
  return dirs.sort();
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry) || entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry)) out.push(full);
  }
  return out;
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.ts')) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function bareSpecifiers(file: string): string[] {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, false, scriptKindFor(file));
  const specs: string[] = [];
  const push = (spec: string) => {
    if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('http:') || spec.startsWith('https:')) return;
    if (BUILTINS.has(spec) || spec.startsWith('node:')) return;
    specs.push(spec);
  };
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      push(node.argument.literal.text);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if (isDynamicImport || isRequire) push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return specs;
}

function packageNameOf(spec: string): string {
  if (spec.startsWith('@')) {
    const [scope, name] = spec.split('/');
    return name ? `${scope}/${name}` : spec;
  }
  return spec.split('/')[0]!;
}

/** Virtual aliases resolved by Vite/esbuild inside apps/desktop (never real npm packages). */
const VIRTUAL_ALIASES: Record<string, ReadonlySet<string>> = {
  'oh-my-f1-viewer': new Set(['omfv']),
};

function isTestOrToolingFile(rel: string): boolean {
  return (
    /\.test\.(ts|tsx|js|mjs|cjs)$/.test(rel) ||
    rel.startsWith('tests/') ||
    rel.startsWith('scripts/') ||
    rel.startsWith('devscripts/') ||
    rel.startsWith('build/') ||
    rel === 'vite.config.ts' ||
    rel === 'vitest.config.ts' ||
    rel === 'build.mjs'
  );
}

describe('workspace dependency boundaries (no phantom dependencies)', () => {
  for (const dir of workspaceDirs()) {
    const relDir = path.relative(ROOT, dir);
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as PkgJson;
    const prodDeps = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]);
    const allDeps = new Set([...prodDeps, ...Object.keys(pkg.devDependencies ?? {})]);
    const virtuals = VIRTUAL_ALIASES[pkg.name] ?? new Set<string>();

    it(`${relDir} (${pkg.name}) only imports declared packages`, () => {
      const violations: string[] = [];
      for (const file of sourceFiles(dir)) {
        const rel = path.relative(dir, file).split(path.sep).join('/');
        for (const spec of bareSpecifiers(file)) {
          const pkgName = packageNameOf(spec);
          if (virtuals.has(pkgName)) continue;
          if (!allDeps.has(pkgName)) {
            violations.push(`${rel} -> ${spec} (${pkgName} missing from ${relDir}/package.json)`);
          }
        }
      }
      expect(violations).toEqual([]);
    });

    it(`${relDir} (${pkg.name}) runtime code does not import devDependencies`, () => {
      const violations: string[] = [];
      for (const file of sourceFiles(dir)) {
        const rel = path.relative(dir, file).split(path.sep).join('/');
        if (isTestOrToolingFile(rel)) continue;
        // Vite bundles apps/desktop/src/ into dist/ at build time, so renderer deps live in devDependencies.
        if (pkg.name === 'oh-my-f1-viewer' && (rel.startsWith('src/') || rel.startsWith('shared/'))) continue;
        // Electron is provided by the Electron runtime (listed in devDependencies in Electron apps).
        for (const spec of bareSpecifiers(file)) {
          const pkgName = packageNameOf(spec);
          if (virtuals.has(pkgName) || pkgName === 'electron') continue;
          if (!prodDeps.has(pkgName)) {
            violations.push(`${rel} -> ${spec} (${pkgName} is only in devDependencies)`);
          }
        }
      }
      expect(violations).toEqual([]);
    });
  }
});
