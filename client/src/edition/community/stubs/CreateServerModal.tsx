/**
 * Community edition stand-in for `@/components/CreateServerModal` (client/build-config/edition.ts).
 * Community runs one server: there is no server to create (the rail's "+" links to RunHQ cloud).
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
interface CreateServerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onCreated: (server: { id: string; name: string }) => void;
}

export function CreateServerModal(_props: CreateServerModalProps) {
  return <></>;
}
