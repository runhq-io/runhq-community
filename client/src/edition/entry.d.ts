/**
 * `@edition/entry` as tooling sees it (tsconfig.json `paths`): the contract
 * every edition's entry meets (types.ts), not one edition's module. The build
 * resolves the specifier to `cloud/entry.tsx` or `community/entry.tsx` by
 * RUNHQ_EDITION (vite.config.ts, vitest.config.ts), and each of those declares
 * `edition: EditionEntry`, so code importing it compiles against either.
 */
import type { EditionEntry } from './types';

export declare const edition: EditionEntry;
