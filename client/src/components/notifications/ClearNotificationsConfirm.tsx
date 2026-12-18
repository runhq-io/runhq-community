import React from 'react';
import { useNotificationsStore, type InboxScope } from '@runhq/ui';
import { ConfirmDialog } from '../dialog/Dialog';

interface Props {
  /** What the clear covers on the server — older notifications not loaded yet included. */
  scope: InboxScope;
  title: string;
  /** Closed: cleared or cancelled. */
  onDone: () => void;
}

/** "Clear all notifications?" — the one step between a click and an inbox emptied for good. */
export const ClearNotificationsConfirm: React.FC<Props> = ({ scope, title, onDone }) => {
  const clearInbox = useNotificationsStore(s => s.clearInbox);
  return (
    <ConfirmDialog
      title={title}
      confirmLabel="Clear"
      tone="danger"
      layer="top"
      testId="clear-notifications-confirm"
      onCancel={onDone}
      onConfirm={() => { void clearInbox(scope); onDone(); }}
    >
      Older ones not shown yet are cleared too.
    </ConfirmDialog>
  );
};
