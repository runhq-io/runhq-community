/**
 * The build's vendor chunks (vite.config.ts `build.rollupOptions.output.manualChunks`).
 */

/**
 * Libraries grouped into their own long-lived chunks.
 *
 * A chunk's file name is the hash of its content, so a library bundled into a
 * chunk with app code is downloaded again on every deploy that touches that
 * app code. Grouped on their own, these keep their file names from one deploy
 * to the next (until the library itself is upgraded), and a returning
 * browser's cached copy (immutable — public/_headers) stays good.
 *
 * Each group is libraries that load together. A group never mixes something
 * the entry needs with something only a lazy page needs, because the entry
 * would then download the whole group. Libraries not listed keep Rollup's own
 * placement: with the chunks that import them, or a shared chunk of their own.
 */
export const VENDOR_CHUNKS: Record<string, readonly string[]> = {
  react: ['react', 'react-dom', 'scheduler', 'react-router', 'react-router-dom', '@remix-run/router', 'zustand', 'use-sync-external-store'],
  i18n: ['i18next', 'react-i18next', 'i18next-browser-languagedetector'],
  icons: ['lucide-react'],
  xterm: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-webgl'],
  flow: ['@xyflow/react', '@xyflow/system', '@dagrejs/dagre', '@dagrejs/graphlib'],
  charts: ['recharts'],
};

const VENDOR_CHUNK_OF = new Map(
  Object.entries(VENDOR_CHUNKS).flatMap(([chunk, pkgs]) => pkgs.map((pkg) => [pkg, `vendor-${chunk}`] as const)),
);

/** The npm package a module belongs to (pnpm's `.pnpm/<id>/node_modules/<pkg>` included), or null for our own source. */
export function packageOf(id: string): string | null {
  const at = id.lastIndexOf('/node_modules/');
  if (at < 0) return null;
  const parts = id.slice(at + '/node_modules/'.length).split('/');
  return parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
}

export function vendorChunk(id: string): string | undefined {
  const pkg = packageOf(id);
  return pkg ? VENDOR_CHUNK_OF.get(pkg) : undefined;
}
