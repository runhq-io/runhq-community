/**
 * Community edition stand-in for `@/components/remoteBrowser/TeamBrowserTurnOnCard` (client/build-config/edition.ts).
 * The team browser runs on RunHQ cloud: no job asks to turn it on.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { JobTeamBrowserTurnOn } from '@runhq/server-protocol';

interface TeamBrowserTurnOnCardViewProps {
  jobId: string;
  request: JobTeamBrowserTurnOn;
  readOnly: boolean;
}

export const TeamBrowserTurnOnCardView: React.FC<TeamBrowserTurnOnCardViewProps> = () => <></>;

export const TeamBrowserTurnOnCard: React.FC<{ jobId: string; readOnly: boolean }> = () => <></>;
