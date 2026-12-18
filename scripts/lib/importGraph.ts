import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

/**
 * Import-graph primitives shared by the isolation gates
 * (`check-oss-package-isolation.ts`, `check-edition-isolation.ts`).
 *
 * Everything is read with TypeScript's own pre-processor, never a regex: it
 * sees static `import`/`export … from`, `import type`, dynamic `import('…')`
 * and `require('…')`, and ignores the same text inside comments and strings.
 */

/** Every module specifier a source file imports (static, type-only, dynamic, require, re-export). */
export function importedSpecifiers(text: string): string[] {
  const info = ts.preProcessFile(text, /* readImportFiles */ true, /* detectJavaScriptImports */ true);
  return info.importedFiles.map((f) => f.fileName);
}

/**
 * Dynamic `import(x)` calls whose argument is not a string literal. The
 * pre-processor cannot see where they point, so a gate that must prove a
 * file is unreachable has to reject them instead of silently missing an edge.
 */
export function nonLiteralDynamicImports(text: string, fileName = 'file.ts'): number[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      !(node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]))
    ) {
      lines.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return lines;
}

const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.d.ts'];

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a relative specifier the way the server's NodeNext build does:
 * `./x.js` names the TypeScript source `./x.ts`; extensionless and directory
 * (`./dir` → `./dir/index.ts`) forms are accepted too. Null when no source
 * file exists (a JSON import, a generated asset, a broken path).
 */
export function resolveRelativeSource(fromFile: string, spec: string): string | null {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates: string[] = [];
  const ext = path.extname(base);
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs' || ext === '.jsx') {
    const stem = base.slice(0, -ext.length);
    const tsExt = ext === '.mjs' ? '.mts' : ext === '.cjs' ? '.cts' : ext === '.jsx' ? '.tsx' : '.ts';
    candidates.push(stem + tsExt, stem + '.tsx', stem + '.d.ts', base);
  } else if (ext === '.ts' || ext === '.tsx') {
    candidates.push(base);
  } else {
    candidates.push(base);
    for (const e of SOURCE_EXTENSIONS) candidates.push(base + e);
    for (const e of SOURCE_EXTENSIONS) candidates.push(path.join(base, 'index' + e));
  }
  for (const c of candidates) if (isFile(c)) return c;
  return null;
}

export interface GraphEdge {
  from: string;
  specifier: string;
  /** Absolute path for a resolved relative import; null for a package / built-in / unresolved import. */
  resolved: string | null;
}

export interface ImportGraph {
  /** Every source file reachable from the entry points (absolute paths). */
  files: Set<string>;
  /** The first edge that reached each file: walk it back to print a path. */
  reachedVia: Map<string, GraphEdge>;
  /** Every non-relative specifier imported by a reachable file. */
  packageImports: GraphEdge[];
  /** Relative imports that resolved to no source file. */
  unresolved: GraphEdge[];
  /** Reachable files with a dynamic import the walker cannot follow. */
  opaqueDynamicImports: Array<{ file: string; line: number }>;
}

/**
 * Breadth-first walk of the relative-import graph from `entries`. Package
 * imports are recorded, not followed: what a package pulls in is that
 * package's own gate's business.
 */
export function walkImportGraph(
  entries: string[],
  readText: (file: string) => string = (f) => readFileSync(f, 'utf8'),
): ImportGraph {
  const graph: ImportGraph = {
    files: new Set(),
    reachedVia: new Map(),
    packageImports: [],
    unresolved: [],
    opaqueDynamicImports: [],
  };
  const queue: string[] = [];
  for (const e of entries) {
    const abs = path.resolve(e);
    if (!existsSync(abs)) throw new Error(`entry point not found: ${abs}`);
    if (!graph.files.has(abs)) {
      graph.files.add(abs);
      queue.push(abs);
    }
  }
  while (queue.length > 0) {
    const file = queue.shift()!;
    const text = readText(file);
    for (const line of nonLiteralDynamicImports(text, file)) {
      graph.opaqueDynamicImports.push({ file, line });
    }
    for (const specifier of new Set(importedSpecifiers(text))) {
      if (!specifier.startsWith('.')) {
        graph.packageImports.push({ from: file, specifier, resolved: null });
        continue;
      }
      const resolved = resolveRelativeSource(file, specifier);
      if (!resolved) {
        graph.unresolved.push({ from: file, specifier, resolved: null });
        continue;
      }
      if (graph.files.has(resolved)) continue;
      graph.files.add(resolved);
      graph.reachedVia.set(resolved, { from: file, specifier, resolved });
      queue.push(resolved);
    }
  }
  return graph;
}

/** The chain of files from an entry point to `file`, entry first. */
export function importChain(graph: ImportGraph, file: string): string[] {
  const chain = [file];
  let cur = graph.reachedVia.get(file);
  while (cur) {
    chain.unshift(cur.from);
    cur = graph.reachedVia.get(cur.from);
  }
  return chain;
}
