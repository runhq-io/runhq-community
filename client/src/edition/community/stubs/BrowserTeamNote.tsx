/**
 * Community edition stand-in for `@/components/remoteBrowser/BrowserTeamNote` (client/build-config/edition.ts).
 * A member's own browser (a remote-browser extension, RunHQ Browser) is RunHQ cloud's: there is no
 * browser job to tell the team about.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';

export const BrowserTeamNote: React.FC<{ where: 'job' | 'settings' }> = () => <></>;
