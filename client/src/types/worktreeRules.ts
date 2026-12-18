/**
 * Re-export shim — worktree-rules DTOs now live in @runhq/ui (used by the
 * ambient window.server bridge declaration).
 *
 * Existing client code that imports from './types/worktreeRules' keeps
 * working.
 */
export type { WorktreeRulesStateDTO } from '@runhq/ui';
