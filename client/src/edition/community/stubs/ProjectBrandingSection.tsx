/**
 * Community edition stand-in for `@/components/ProjectBrandingSection` (client/build-config/edition.ts).
 * The project's public page (website link, cover, logo) is RunHQ cloud's
 * public board, stored by its API: a Community project has none.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
interface Props {
  serverId: string;
  projectId: string;
}

export function ProjectBrandingSection(_props: Props): null {
  return null;
}
