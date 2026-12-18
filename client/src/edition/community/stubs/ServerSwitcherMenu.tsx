/**
 * Community edition stand-in for `@/components/ServerSwitcherMenu` (client/build-config/edition.ts).
 * Community runs one server: there is nothing to switch to.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type { ServerSwitcherMenuProps } from '@/components/serverSwitcherMenuProps';

export type { ServerSwitcherMenuProps, SwitcherServer } from '@/components/serverSwitcherMenuProps';

export function ServerSwitcherMenu(_props: ServerSwitcherMenuProps) {
  return <></>;
}
