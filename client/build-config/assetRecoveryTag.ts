/**
 * Inlines the entry-failure recovery (src/boot/assetCacheRepair.ts) into
 * index.html as a classic script, ahead of the entry module.
 *
 * It has to be inline and classic: it handles the entry module (or one of its
 * static imports) failing to load, when none of the app's own modules runs.
 * Compiled from the same TypeScript the app and its tests use, so there is one
 * implementation, not a hand-copied snippet.
 */
import path from 'path';
import { readFile } from 'fs/promises';
import { transformWithEsbuild, type HtmlTagDescriptor, type Plugin } from 'vite';

const SOURCE = path.resolve(__dirname, '../src/boot/assetCacheRepair.ts');
const GLOBAL = '__runhqAssetRecovery';

export async function assetRecoveryScript(): Promise<string> {
  const source = await readFile(SOURCE, 'utf8');
  const { code } = await transformWithEsbuild(source, SOURCE, {
    loader: 'ts',
    format: 'iife',
    globalName: GLOBAL,
    minify: true,
    target: 'es2019',
  });
  return `${code.trim()}\n${GLOBAL}.installEntryFailureRecovery();`;
}

export function assetRecoveryTag(): Plugin {
  return {
    name: 'runhq-asset-recovery',
    async transformIndexHtml(): Promise<HtmlTagDescriptor[]> {
      return [{ tag: 'script', children: await assetRecoveryScript(), injectTo: 'head-prepend' }];
    },
  };
}
