/**
 * Community edition stand-in for `@/components/widget/WidgetUsers` (client/build-config/edition.ts).
 * The widget's users are RunHQ cloud's.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { ProjectSettingsTarget } from '@runhq/ui';

interface Props {
  serverId: string;
  projectId: string;
  onOpen: (place: ProjectSettingsTarget) => void;
}

export const WidgetUsers: React.FC<Props> = () => <></>;
