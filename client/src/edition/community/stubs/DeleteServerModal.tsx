/**
 * Community edition stand-in for `@/components/DeleteServerModal` (client/build-config/edition.ts).
 * Community runs one server, on this computer: RunHQ does not delete it.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';

interface DeleteServerModalProps {
  serverName: string;
  description: string;
  notice?: React.ReactNode;
  onConfirm: (confirmedServerName: string) => Promise<void>;
  onCancel: () => void;
  error?: string | null;
}

export const DeleteServerModal: React.FC<DeleteServerModalProps> = () => <></>;
