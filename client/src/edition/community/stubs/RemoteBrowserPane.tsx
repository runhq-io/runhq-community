/**
 * Community edition stand-in for `@/components/remoteBrowser/RemoteBrowserPane` (client/build-config/edition.ts).
 * A job's browser — a member's own through a remote-browser extension or RunHQ Browser, or the team
 * browser — is RunHQ cloud's (server/src/ee/): a Community job has none.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { JobBrowser } from '@runhq/server-protocol';

export const RemoteBrowserPane: React.FC<{ jobId: string; view: JobBrowser; shown?: boolean; onHide?: () => void }> = () => <></>;

export const BrowserTabLabel: React.FC = () => <></>;
