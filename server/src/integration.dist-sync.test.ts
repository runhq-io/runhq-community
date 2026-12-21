import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';

/**
 * DIST SYNC CHECK
 *
 * Ensures the compiled dist/ is in sync with src/ for critical functionality.
 */

describe('DIST SYNC CHECK - cloudApiUrl fallback', () => {
  const distServerPath = join(__dirname, '../dist/server.js');
  const srcServerPath = join(__dirname, 'server.ts');
  const srcCommunityEntryPath = join(__dirname, 'main.community.ts');
  const srcLoadEnvPath = join(__dirname, 'loadEnv.ts');

  it('src/server.ts should have cloudApiUrl fallback', () => {
    const srcContent = readFileSync(srcServerPath, 'utf-8');

    // The source SHOULD have the fallback logic
    const hasFallbackLogic = srcContent.includes('config.apiUrl || config.cloudApiUrl');

    expect(
      hasFallbackLogic,
      'src/server.ts should contain: config.apiUrl || config.cloudApiUrl'
    ).toBe(true);
  });

  it('src/loadEnv.ts should load .env with dotenv', () => {
    const srcContent = readFileSync(srcLoadEnvPath, 'utf-8');

    const hasDotenvImport = srcContent.includes("import dotenv from 'dotenv'");
    const hasDotenvConfig = srcContent.includes('dotenv.config');

    expect(hasDotenvImport, 'src/loadEnv.ts should import dotenv').toBe(true);
    expect(hasDotenvConfig, 'src/loadEnv.ts should call dotenv.config').toBe(true);
  });

  // Each composition root loads the .env files (loadEnv.ts loadEnvFiles) before anything reads the config. The
  // Community entry's is checked here; the cloud entry's (index.ts, and its error monitoring, ee/instrument.ts) in
  // ee/cloudEntry.test.ts.
  it('src/main.community.ts loads the .env files and runs the shared server main', () => {
    const srcContent = readFileSync(srcCommunityEntryPath, 'utf-8');
    expect(srcContent, 'src/main.community.ts should call loadEnvFiles()').toContain('loadEnvFiles();');
    expect(srcContent, 'src/main.community.ts should start through runServerMain').toContain('runServerMain(');
  });

  it('dist/server.js should exist after build', () => {
    if (!existsSync(distServerPath)) {
      throw new Error(`dist/server.js not found - run 'pnpm build'`);
    }

    const distContent = readFileSync(distServerPath, 'utf-8');

    // Check that the dist has the cloudApiUrl fallback
    const hasCloudApiUrl = distContent.includes('cloudApiUrl');

    expect(
      hasCloudApiUrl,
      `dist/server.js is missing cloudApiUrl - run 'pnpm build' to recompile`
    ).toBe(true);
  });
});
