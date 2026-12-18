/**
 * Community edition stand-in for `@/components/tools/sdkRequirement` (client/build-config/edition.ts).
 * A project's SDK readiness is what RunHQ cloud has seen of its RunHQ SDK: a
 * Community app has no cloud to ask, so a tool that needs the SDK is drawn
 * unchecked.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
import type { ToolRequirementState } from '@/components/tools/ToolLibraryView';

export function useSdkRequirementState(_serverId: string | undefined, _projectId: string): ToolRequirementState {
  return 'unchecked';
}
