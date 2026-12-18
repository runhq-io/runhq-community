/**
 * Re-export shim — sandbox DTOs now live in @runhq/ui (used by the
 * ambient window.server bridge declaration).
 *
 * Existing client code that imports from './types/sandbox' keeps working.
 */
export type {
  SandboxAllowlistEntryDTO,
  SandboxStateDTO,
  SandboxScanSuggestion,
  SandboxScanResultDTO,
} from '@runhq/ui';
