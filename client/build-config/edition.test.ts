import fs from 'fs';
import os from 'os';
import path from 'path';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';
import { COMMUNITY_EXCLUDED_PUBLIC_FILES, communityOverlay, editionModules, resolveEdition, stubForMissing } from './edition';

describe('resolveEdition', () => {
  it('is the cloud when unset, and Community only when asked for', () => {
    expect(resolveEdition(undefined)).toBe('cloud');
    expect(resolveEdition('')).toBe('cloud');
    expect(resolveEdition('cloud')).toBe('cloud');
    expect(resolveEdition(' community ')).toBe('community');
  });

  it('refuses anything else, rather than building the wrong edition', () => {
    expect(() => resolveEdition('Community')).toThrow(/RUNHQ_EDITION/);
    expect(() => resolveEdition('ee')).toThrow(/RUNHQ_EDITION/);
  });
});

describe('the Community public files', () => {
  it('leaves the Cloudflare Pages files out of the public files', () => {
    expect([...COMMUNITY_EXCLUDED_PUBLIC_FILES].sort()).toEqual(['_headers', '_redirects']);
  });
});

describe('the Community module swap in the public tree, where the originals are absent', () => {
  const stubs = { 'src/cloud/Billing.tsx': 'src/stubs/Billing.tsx' };

  it('names the stub for a missing original however the import spells it', () => {
    const root = '/r';
    const importer = '/r/src/shared/Shell.tsx';
    expect(stubForMissing(root, '../cloud/Billing', importer, stubs)).toBe('/r/src/stubs/Billing.tsx');
    expect(stubForMissing(root, '../cloud/Billing.js', importer, stubs)).toBe('/r/src/stubs/Billing.tsx');
    expect(stubForMissing(root, '/r/src/cloud/Billing', importer, stubs)).toBe('/r/src/stubs/Billing.tsx'); // after the `@/` alias
    expect(stubForMissing(root, '../cloud/Other', importer, stubs)).toBeNull();
    expect(stubForMissing(root, 'react', importer, stubs)).toBeNull();
  });

  it('builds with the stub when only the stub exists', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edition-swap-'));
    try {
      fs.mkdirSync(path.join(root, 'src/stubs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src/main.ts'), "import { plan } from './cloud/Billing';\nexport const shown = plan;\n");
      fs.writeFileSync(path.join(root, 'src/stubs/Billing.tsx'), "export const plan = 'community-stub';\n");
      const out = await build({
        root,
        logLevel: 'silent',
        configFile: false,
        plugins: [editionModules(root, stubs)],
        build: { write: false, lib: { entry: path.join(root, 'src/main.ts'), formats: ['es'], fileName: 'main' } },
      });
      const code = (Array.isArray(out) ? out[0] : out as { output: { code?: string }[] }).output.map((o) => o.code ?? '').join('');
      expect(code).toContain('community-stub');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the export overlay, in the private tree', () => {
  it('builds with the Community version of each file the export replaces', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'edition-overlay-'));
    try {
      fs.mkdirSync(path.join(repo, 'pkg/src'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'community/public/pkg/src'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'community.manifest.json'), JSON.stringify({ overlay: { from: 'community/public', replaces: ['pkg/src/registry.ts'] } }));
      fs.writeFileSync(path.join(repo, 'pkg/src/main.ts'), "import { tools } from './registry.js';\nexport const shown = tools;\n");
      fs.writeFileSync(path.join(repo, 'pkg/src/registry.ts'), "export const tools = 'cloud-registry';\n");
      fs.writeFileSync(path.join(repo, 'community/public/pkg/src/registry.ts'), "export const tools = 'community-registry';\n");
      const out = await build({
        root: repo,
        logLevel: 'silent',
        configFile: false,
        plugins: [communityOverlay(repo)],
        build: { write: false, lib: { entry: path.join(repo, 'pkg/src/main.ts'), formats: ['es'], fileName: 'main' } },
      });
      const code = (Array.isArray(out) ? out[0] : out as { output: { code?: string }[] }).output.map((o) => o.code ?? '').join('');
      expect(code).toContain('community-registry');
      expect(code).not.toContain('cloud-registry');
      // A workspace package's built copy is the same file, replaced too.
      fs.mkdirSync(path.join(repo, 'pkg/dist'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'pkg/dist/registry.js'), "export const tools = 'cloud-registry';\n");
      fs.writeFileSync(path.join(repo, 'pkg/src/viaDist.ts'), "import { tools } from '../dist/registry.js';\nexport const shown = tools;\n");
      const viaDist = await build({
        root: repo,
        logLevel: 'silent',
        configFile: false,
        plugins: [communityOverlay(repo)],
        build: { write: false, lib: { entry: path.join(repo, 'pkg/src/viaDist.ts'), formats: ['es'], fileName: 'main' } },
      });
      const distCode = (Array.isArray(viaDist) ? viaDist[0] : viaDist as { output: { code?: string }[] }).output.map((o) => o.code ?? '').join('');
      expect(distCode).toContain('community-registry');
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('is nothing in the public tree, which has no manifest (the files are already replaced)', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'edition-overlay-'));
    try {
      expect(communityOverlay(repo)).toBeNull();
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
