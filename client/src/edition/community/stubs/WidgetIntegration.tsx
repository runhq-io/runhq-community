/**
 * Community edition stand-in for `@/components/widget/WidgetIntegration` (client/build-config/edition.ts).
 * The widget (forum, roles, sign-in) is served by RunHQ cloud.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { Project } from '@runhq/server-protocol';
import type { ProjectSettingsTarget } from '@runhq/ui';

type WidgetIntegrationTarget = {
  kind: 'project';
  project: Project;
  serverId: string;
};

type WidgetPane = 'widget' | 'forum' | 'roles';

interface Props {
  target: WidgetIntegrationTarget;
  pane: WidgetPane;
  onOpen: (place: ProjectSettingsTarget) => void;
  header?: React.ReactNode;
}

const WidgetIntegration: React.FC<Props> = () => <></>;
export default WidgetIntegration;
