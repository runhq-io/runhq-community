/**
 * Community edition stand-in for `@/components/errors/ErrorsView` (client/build-config/edition.ts).
 * Errors (the RunHQ SDK's error stream) is a paid RunHQ cloud module.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';

interface ErrorsViewProps {
  projectId: string;
  serverId?: string;
  embedded?: boolean;
}

export const ErrorsView: React.FC<ErrorsViewProps> = () => <></>;
export default ErrorsView;
