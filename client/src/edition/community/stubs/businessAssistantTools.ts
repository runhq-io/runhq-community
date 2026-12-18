/**
 * Community edition stand-in for `@/components/chat/assistant/businessAssistantTools` (client/build-config/edition.ts).
 * The assistant's tools for Sales & Support, Marketing and Revenue act through
 * those paid modules: a Community app runs none of them, so a call to one is
 * refused as a tool this client does not run.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
import type { AssistantToolExecutor } from '@/components/chat/assistant/assistantToolInput';

export const businessAssistantTools: Record<string, AssistantToolExecutor> = {};
