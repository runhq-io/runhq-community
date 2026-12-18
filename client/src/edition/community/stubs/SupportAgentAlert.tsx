/**
 * Community edition stand-in for `@/components/inbox/SupportAgentAlert` (client/build-config/edition.ts).
 * The support agent answers the widget's chats — Sales & Support (paid): a
 * Community project has none to warn about.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { SupportAgentStatus } from '@runhq/ui';

export interface SupportAgentAlertProps {
  status: SupportAgentStatus | null | undefined;
  onOpen?: () => void;
  openLabel?: string;
}

export const SupportAgentAlert: React.FC<SupportAgentAlertProps> = () => <></>;
