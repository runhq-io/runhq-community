/**
 * Community edition stand-in for `@/components/widget/SdkInstall` (client/build-config/edition.ts).
 * The RunHQ SDK reports to RunHQ cloud.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { Project } from '@runhq/server-protocol';
import type { ProjectSettingsTarget } from '@runhq/ui';

type SdkInstallTarget = {
  kind: 'project';
  project: Project;
  serverId: string;
};

interface Props {
  target: SdkInstallTarget;
  onOpen: (place: ProjectSettingsTarget) => void;
}

const SdkInstall: React.FC<Props> = () => <></>;
export default SdkInstall;
