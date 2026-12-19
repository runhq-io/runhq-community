import { describe, it, expect } from 'vitest';
import { packageOf, vendorChunk } from './vendorChunks';

const PNPM = '/repo/node_modules/.pnpm';

describe('packageOf', () => {
  it('names the package under pnpm’s nested layout, scoped or not', () => {
    expect(packageOf(`${PNPM}/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/cjs/react-dom.production.min.js`)).toBe('react-dom');
    expect(packageOf(`${PNPM}/@xterm+xterm@5.5.0/node_modules/@xterm/xterm/lib/xterm.js`)).toBe('@xterm/xterm');
    expect(packageOf('/repo/client/node_modules/react/index.js')).toBe('react');
  });

  it('is null for the app’s own source', () => {
    expect(packageOf('/repo/client/src/App.tsx')).toBeNull();
    expect(packageOf('/repo/packages/ui/src/index.ts')).toBeNull();
  });
});

describe('vendorChunk', () => {
  it('groups the libraries that load together', () => {
    expect(vendorChunk(`${PNPM}/react-dom@18.3.1_react@18.3.1/node_modules/react-dom/index.js`)).toBe('vendor-react');
    expect(vendorChunk(`${PNPM}/react-router@7.18.8_react-dom@18.3.1_react@18.3.1/node_modules/react-router/dist/index.js`)).toBe('vendor-react');
    expect(vendorChunk(`${PNPM}/@xterm+addon-webgl@0.18.0/node_modules/@xterm/addon-webgl/lib/addon-webgl.js`)).toBe('vendor-xterm');
    expect(vendorChunk(`${PNPM}/@xyflow+react@12.10.2/node_modules/@xyflow/react/dist/esm/index.js`)).toBe('vendor-flow');
  });

  it('leaves everything else to Rollup — a lazy-only library must not be pulled into a group the entry loads', () => {
    // mermaid and CodeMirror are only ever imported from lazy chunks.
    expect(vendorChunk(`${PNPM}/mermaid@11.0.0/node_modules/mermaid/dist/mermaid.core.mjs`)).toBeUndefined();
    expect(vendorChunk(`${PNPM}/@codemirror+view@6.43.0/node_modules/@codemirror/view/dist/index.js`)).toBeUndefined();
    // A package whose name only STARTS like a grouped one.
    expect(vendorChunk(`${PNPM}/react-markdown@9.0.1/node_modules/react-markdown/index.js`)).toBeUndefined();
    expect(vendorChunk('/repo/client/src/App.tsx')).toBeUndefined();
  });
});
